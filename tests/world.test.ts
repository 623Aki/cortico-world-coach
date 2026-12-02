/**
 * The poll loop, exercised against a fake client.
 *
 * What is under test here is the behaviour that a live client makes hard to check: how many requests a
 * tick costs, when the queue list is re-read, when an event is pushed, and what the tools say when the
 * client stops answering. The transport and the lockfile lookup are injected for that reason.
 */
import { createCipheriv } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coachDefaults, type CoachConfigSection } from '../src/config.ts';
import { CHAMP_SELECT_PATH, SUBSET_PATH } from '../src/champselect.ts';
import { CHAMPION_SUMMARY_PATH } from '../src/champions.ts';
import { deriveKey } from '../src/icreate.ts';
import type { RunningProcesses } from '../src/game.ts';
import { LcdClient } from '../src/lcd.ts';
import { LcuError, type ClientCredentials } from '../src/lcu.ts';
import { AramhexSource } from '../src/sources/aramhex.ts';
import { RiftRankSource } from '../src/sources/rift-rank.ts';
import { MetatftSource } from '../src/sources/metatft.ts';
import { TftStaticSource } from '../src/sources/tft-static.ts';
import { AugmentSource } from '../src/sources/augments.ts';
import type { TftLogFacts } from '../src/tftlog.ts';
import type { TftEogSummary } from '../src/tfteog.ts';
import { CoachWorld, ADVICE_EVENT, AUGMENT_EVENT, GAMEOVER_EVENT, MOMENT_EVENT, PHASE_EVENT, READY_CHECK_ACCEPT_PATH, READY_CHECK_STATE_PATH, RESULT_EVENT } from '../src/world.ts';
import type { WorldHost } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';

const LOCKFILE: ClientCredentials = {
  pid: 100,
  port: 5000,
  password: 'secret',
  protocol: 'https',
  source: 'lockfile',
  file: 'C:\\x\\lockfile',
};

const QUEUES = [
  { id: 420, name: 'Ranked Solo/Duo', type: 'RANKED_SOLO_5x5', gameSelectModeGroup: 'kSummonersRift', isRanked: true },
  { id: 2400, name: 'ARAM: Mayhem', type: 'KIWI', gameSelectModeGroup: 'kARAM', isRanked: false },
  { id: 450, name: '极地大乱斗', type: 'ARAM_UNRANKED_5x5', gameSelectModeGroup: 'kARAM', isRanked: false },
];

/** 客户端自己的英雄表，只留断言要用的几个。 */
const CHAMPIONS = [
  { id: 1, name: '安妮', alias: 'Annie', roles: ['mage'] },
  { id: 54, name: '墨菲特', alias: 'Malphite', roles: ['tank'] },
  { id: 157, name: '亚索', alias: 'Yasuo', roles: ['fighter'] },
  { id: 238, name: '劫', alias: 'Zed', roles: ['assassin'] },
  { id: 950, name: '纳亚菲利', alias: 'Naafiri', roles: ['assassin', 'fighter'] },
];

/**
 * aramhex 的离线替身：三份文件各给一条最小样本，覆盖「英雄榜」「英雄 × 强化」两条路径。
 * 出网地址写在这里，测试一改就能看出哪份文件被读了。
 */
function fakeAramhex() {
  return new AramhexSource({
    fetchJson: async (url: string) => {
      if (url.endsWith('latest.json')) {
        return {
          patch: '16.23',
          path: 'patches/16.23/normal',
          snapshot_at: '2026-11-26T09:00:00+08:00',
          matches: 8_401_866,
        };
      }
      if (url.endsWith('heroes.json')) {
        return {
          '238': { name: '劫', title: '影流之主', win_rate: 0.523, pick_rate: 0.061, rank: 12, games: 120000, low_sample: false },
          '950': { name: '纳亚菲利', title: '百裂冥犬', win_rate: 0.511, pick_rate: 0.02, rank: 40, games: 9000, low_sample: false },
          '157': { name: '亚索', title: '疾风剑豪', win_rate: 0.55, pick_rate: 0.07, rank: 3, games: 300000, low_sample: false },
        };
      }
      if (url.endsWith('hero_augments.json')) {
        return {
          '238': {
            '1': { games: 612, win_rate: 0.612, wins: 375, low_sample: false },
            '2': { games: 210, win_rate: 0.55, wins: 116, low_sample: true },
            '3': { games: 90, win_rate: 0.48, wins: 43, low_sample: true },
          },
        };
      }
      throw new Error(`测试没有准备这个地址：${url}`);
    },
  });
}

/**
 * 101 峡谷分路榜的离线替身：中路五行，含一个 T0。`R17960` 这个别名与真实应答一致，
 * 顺带证明「别名不写死」在整条链路上成立。
 */
function fakeRiftRank() {
  const details = [
    '1_105_T0_MIDDLE_52.96_5.36_13.72_268,31,75_0_0_0',
    '2_3_T1_MIDDLE_51.35_6.93_4.4_901,86,91_18_0_0',
    '3_112_T1_MIDDLE_50.92_8.85_11.68_38,101,84_-1_0_1',
    '41_54_T2_MIDDLE_48.3_6.1_6.2_1_0_0_0',
    '44_238_T4_MIDDLE_47.3_6.1_6.1_4_2_0_0',
  ].join('#');
  return new RiftRankSource({
    now: () => Date.UTC(2026, 10, 27, 12, 0, 0),
    fetchJson: async (url: string) => {
      if (url.includes('versionlist')) return { data: [{ name: '16.23' }, { name: '16.22' }] };
      // 只对 16.23 有数据：用来验证「客户端版本没数据就退一版，并在 note 里说出来」。
      if (!url.includes('version_id=16.23')) return { data: { _fieldValues: { R17960: '' } } };
      return {
        data: {
          _fieldValues: {
            R17960: JSON.stringify({ dtstatdate: '20261126', datadetails: details }),
          },
        },
      };
    },
  });
}

/** A client that answers the four paths this World uses, and can be told to stop answering any of them. */
class FakeClient {
  readonly calls: string[] = [];
  phase = 'Lobby';
  session: Record<string, unknown> = {
    phase: 'Lobby',
    gameData: { gameMode: 'CLASSIC', queue: { id: 420, name: 'Ranked Solo/Duo' } },
  };
  version: unknown = '14.23.1';
  queues: unknown = QUEUES;
  champions: unknown = CHAMPIONS;
  /** 选人会话；`null` 表示客户端回 404（不在选人阶段）。 */
  champSelect: unknown = null;
  /** 新版大乱斗的「本轮候选」；`null` 表示这个端点 404（旧客户端没有它）。 */
  subset: unknown = null;
  failSession = false;
  session404 = false;
  failQueues = false;
  failSummoner = false;
  failEverything = false;
  /** 云顶段位；`null` 表示客户端没给（404）。 */
  tftRank: unknown = null;
  /**
   * `/lol-matchmaking/v1/ready-check` 的应答。`null` 表示 404（没有确认在等）。
   * 云顶独立版的 gameflow 恒为 None，自动接受只能靠这个端点判断，所以要能被单独设置。
   */
  readyCheck: unknown = null;
  /** `/lol-chat/v1/me` 的应答。云顶独立版在不在局内只能靠它的 `lol.gameStatus` 判。 */
  chatMe: unknown = { lol: { gameStatus: 'outOfGame', gameMode: 'KIWI', queueId: '', gameId: '' } };
  puuid = 'c091ef39-359e-5f7a-aba9-c9589ea1ef5e';
  /** `/lol-end-of-game/v1/eog-stats-block` 的应答；`null` 表示 404（结算面板还没准备好）。 */
  eogStats: unknown = null;

  async get(_credentials: ClientCredentials, path: string): Promise<unknown> {
    this.calls.push(path);
    if (this.failEverything) throw new Error(`${path} answered 500`);
    switch (path) {
      case '/lol-gameflow/v1/gameflow-phase':
        return this.phase;
      case '/lol-gameflow/v1/session':
        if (this.failSession) throw new Error('/lol-gameflow/v1/session answered 500');
        if (this.session404) throw new LcuError('/lol-gameflow/v1/session answered 404', 404);
        return this.session;
      case '/lol-patch/v1/game-version':
        return this.version;
      case '/lol-summoner/v1/current-summoner':
        if (this.failSummoner) throw new Error('/lol-summoner/v1/current-summoner answered 500');
        return { puuid: this.puuid, displayName: 'test' };
      case '/lol-game-queues/v1/queues':
      case '/lol-game-data/assets/v1/queues.json':
        if (this.failQueues) throw new Error(`${path} answered 404`);
        return this.queues;
      case CHAMPION_SUMMARY_PATH:
        return this.champions;
      case CHAMP_SELECT_PATH:
        if (this.champSelect === null) throw new LcuError(`${CHAMP_SELECT_PATH} answered 404`, 404);
        return this.champSelect;
      case SUBSET_PATH:
        if (this.subset === null) throw new LcuError(`${SUBSET_PATH} answered 404`, 404);
        return this.subset;
      case '/lol-ranked/v1/current-ranked-stats':
        if (this.tftRank === null) throw new LcuError('/lol-ranked/v1/current-ranked-stats answered 404', 404);
        return this.tftRank;
      case READY_CHECK_STATE_PATH:
        if (this.readyCheck === null) throw new LcuError(`${READY_CHECK_STATE_PATH} answered 404`, 404);
        return this.readyCheck;
      case '/lol-chat/v1/me':
        return this.chatMe;
      case '/lol-end-of-game/v1/eog-stats-block':
        if (this.eogStats === null) throw new LcuError('/lol-end-of-game/v1/eog-stats-block answered 404', 404);
        return this.eogStats;
      default:
        throw new Error(`${path} answered 404`);
    }
  }

  count(path: string): number {
    return this.calls.filter((call) => call === path).length;
  }
}

function makeWorld(
  client: FakeClient,
  credentials: ClientCredentials | null = LOCKFILE,
  cfg: Partial<CoachConfigSection> = {},
  augments?: AugmentSource,
  extra: {
    aramhex?: AramhexSource;
    /** 峡谷分路榜；默认给离线替身，单测不联网。 */
    riftRank?: RiftRankSource;
    lcd?: LcdClient;
    post?(credentials: ClientCredentials, path: string): Promise<unknown>;
    metatft?: MetatftSource;
    tftStatic?: TftStaticSource;
    /** 进程检查；默认「LoL 客户端在、TFT 不在」，云顶相关的用例要换成 tft: true。 */
    presence?: () => Promise<RunningProcesses>;
    /** TFT 日志；默认没有，免得单测去读本机真在写的那份。 */
    tftLog?: () => TftLogFacts | null;
    /** TFT 局末统计；默认没有，免得读进本机上上一局的残留。 */
    tftEog?: () => { summary: TftEogSummary | null; mtimeMs: number; reason: string };
    /** 部署目录；`voiceProfile = custom` 从这里读话术包。默认临时目录，读不到任何文件。 */
    botDir?: string;
    /** 账本文件；默认不注入（走构造函数里的部署目录推导）。 */
    ledgerFile?: string;
  } = {},
) {
  const section = {
    ...coachDefaults(),
    enabled: true,
    pollSeconds: 1,
    // 单测把两档都压到 1 秒：用例靠「推进 N 秒」来数拍子，档位切换不该偷偷改变拍数。
    // 两档与退避本身的行为在 tests/polling.test.ts 里按秒数单测，这里只管接线。
    idlePollSeconds: 1,
    // 默认指向一个不存在的日志，免得单测去读本机真实的那份。
    mayhemLog: join(tmpdir(), 'coach-no-such-icreate.log'),
    ...cfg,
  } as CoachConfigSection;
  const ctx = {
    id: 'coach',
    cfg: section,
    timezone: 'Asia/Shanghai',
    botName: 'Coo',
    botDir: extra.botDir ?? join(tmpdir(), 'coach-no-such-botdir'),
    // 设置页写回配置就走这里；框架的实现是深合并进 worlds.coach 同时落盘，这里只需活对象同步。
    persist: (patch: Partial<CoachConfigSection>) => Object.assign(section, patch),
  } as unknown as WorldContext<CoachConfigSection>;
  const world = new CoachWorld(ctx, {
    get: (target, path) => client.get(target, path),
    credentials: async () => ({ credentials, tried: ['lockfile 可用（测试）'] }),
    presence: extra.presence ?? (async () => ({ client: true, lol: true, tft: false, game: false })),
    tftLog: extra.tftLog ?? (() => null),
    tftEog: extra.tftEog ?? (() => ({ summary: null, mtimeMs: 0, reason: '测试没有准备局末统计' })),
    aramhex: extra.aramhex ?? fakeAramhex(),
    riftRank: extra.riftRank ?? fakeRiftRank(),
    // 局内接口默认不可用：没有对局的机器上本来就不会有人听 2999。
    lcd: extra.lcd ?? new LcdClient({ get: async () => { throw new Error('2999 没人应答'); } }),
    ...(augments ? { augments } : {}),
    ...(extra.post ? { post: extra.post } : {}),
    ...(extra.metatft ? { metatft: extra.metatft } : { metatft: fakeMetatft() }),
    ...(extra.tftStatic ? { tftStatic: extra.tftStatic } : { tftStatic: fakeTftStatic() }),
    ...(extra.ledgerFile ? { ledgerFile: extra.ledgerFile } : {}),
  });
  // 设置页的测试要断言「某些字段没有被写进去」，所以把活配置段挂到实例上。
  (world as unknown as { cfgForTest: CoachConfigSection }).cfgForTest = section;
  return world;
}

/** 拿测试挂在实例上的活配置段。 */
function configOf(world: CoachWorld): CoachConfigSection {
  return (world as unknown as { cfgForTest: CoachConfigSection }).cfgForTest;
}

function makeHost() {
  return { pushEvent: vi.fn(async () => ({ cursor: 0 })) } as unknown as WorldHost;
}

/** 某一类事件的正文列表，按推送顺序。 */
function eventsOf(host: WorldHost, type: string): Array<Record<string, unknown>> {
  const calls = (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls;
  return calls.map(([event]) => event).filter((event) => event.type === type);
}

async function toolText(world: CoachWorld, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const tool = world.tools().find((decl) => decl.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args, {} as never);
  return String(result);
}

const started: CoachWorld[] = [];

afterEach(() => {
  for (const world of started.splice(0)) void world.stop();
  vi.useRealTimers();
});

describe('CoachWorld', () => {
  it('reports the stage, the mode, the queue and the version', async () => {
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('阶段：大厅');
    expect(state).toContain('模式：召唤师峡谷');
    expect(state).toContain('队列：单双排 · Ranked Solo/Duo');
    expect(state).toContain('版本：14.23.1');
  });

  it('classifies a Mayhem session from the queue id alone', async () => {
    const client = new FakeClient();
    client.session = {
      phase: 'InProgress',
      gameData: { gameMode: 'KIWI', queue: { id: 2400, name: 'ARAM: Mayhem' } },
    };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('模式：海克斯大乱斗');
    expect(state).toContain('队列：海克斯大乱斗 · ARAM: Mayhem');
  });

  it('reads the queue list and the version once, however many ticks run', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(6000);

    expect(client.count('/lol-game-queues/v1/queues')).toBe(1);
    expect(client.count('/lol-patch/v1/game-version')).toBe(1);
    expect(client.count('/lol-gameflow/v1/session')).toBeGreaterThanOrEqual(6);
  });

  it('pushes one event per stage change, with the queue kind attached', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const host = makeHost();
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    client.session = { phase: 'ChampSelect', gameData: { gameMode: 'CLASSIC', queue: { id: 420 } } };
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.pushEvent).toHaveBeenCalledTimes(1);
    const event = (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0][0];
    expect(event.type).toBe(PHASE_EVENT);
    expect(event.text).toContain('选择英雄');
    expect(event.meta).toMatchObject({ phase: 'ChampSelect', queueKind: 'ranked-solo', patch: '14.23.1' });

    await vi.advanceTimersByTimeAsync(2000);
    expect(host.pushEvent).toHaveBeenCalledTimes(1);
  });

  it('says one ready-to-say line when the match starts', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const host = makeHost();
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', queue: { id: 420 }, gameId: 9011 } };
    await vi.advanceTimersByTimeAsync(1000);

    const moments = eventsOf(host, MOMENT_EVENT);
    expect(moments).toHaveLength(1);
    // 成句，不是台账：模型拿到就能直接说，不必自己编。
    expect(moments[0].text).toBe('进了（单双排）。');
    expect(moments[0].meta).toMatchObject({ line: 'rift', kind: 'milestone', at: '00:00' });
  });

  it('does not re-say the opening line when the client reconnects', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const host = makeHost();
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    const game = { gameMode: 'CLASSIC', queue: { id: 420 }, gameId: 9011 };
    client.session = { phase: 'InProgress', gameData: game };
    await vi.advanceTimersByTimeAsync(1000);
    // 掉线重连：阶段变了，但判出来仍然是「局内」——这不是新的一局。
    client.session = { phase: 'Reconnect', gameData: game };
    await vi.advanceTimersByTimeAsync(1000);
    client.session = { phase: 'InProgress', gameData: game };
    await vi.advanceTimersByTimeAsync(1000);

    expect(eventsOf(host, MOMENT_EVENT)).toHaveLength(1);
  });

  it('puts what it already said at the end of coach_live', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', queue: { id: 420 }, gameId: 9011 } };
    await vi.advanceTimersByTimeAsync(1000);

    const live = await toolText(world, 'coach_live');
    // 回看报事实与条数，不复述「它当时说的原话」（§13.5）。
    expect(live).toContain('这一局说过 1 条（事实）：');
    expect(live).toContain('进了（单双排）');
  });

  it('re-reads the queue list when a different client answers', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    let current: ClientCredentials | null = LOCKFILE;
    const ctx = {
      id: 'coach',
      cfg: { ...coachDefaults(), enabled: true, pollSeconds: 1, idlePollSeconds: 1 } as CoachConfigSection,
      timezone: 'Asia/Shanghai',
    } as unknown as WorldContext<CoachConfigSection>;
    const world = new CoachWorld(ctx, {
      get: (target, path) => client.get(target, path),
      credentials: async () => ({ credentials: current, tried: ['进程命令行可用（测试）'] }),
      presence: async () => ({ client: true, lol: true, tft: false, game: true }),
    });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(2000);
    expect(client.count('/lol-game-queues/v1/queues')).toBe(1);

    // The client restarts: the old port stops answering and the lockfile names a new one.
    client.failEverything = true;
    current = { ...LOCKFILE, pid: 200, port: 5001 };
    await vi.advanceTimersByTimeAsync(1000);
    // Still nothing to read from the new client, so the catalogue stays unloaded and says so.
    expect(await toolText(world, 'coach_health')).toContain('队列表：没取到');

    client.failEverything = false;
    const attempts = client.count('/lol-game-queues/v1/queues');
    await vi.advanceTimersByTimeAsync(61_000);
    expect(client.count('/lol-game-queues/v1/queues')).toBeGreaterThan(attempts);
    expect(await toolText(world, 'coach_health')).toContain('队列表：game-queues');
    expect(await toolText(world, 'coach_state')).toContain('版本：14.23.1');
  });

  it('still classifies by id when the queue list will not load', async () => {
    const client = new FakeClient();
    client.failQueues = true;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_state')).toContain('队列：单双排 · Ranked Solo/Duo');
    expect(await toolText(world, 'coach_health')).toContain('队列表：没取到');
  });

  it('says the client is unreachable instead of guessing, and recovers', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    client.failSession = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await toolText(world, 'coach_state')).toContain('读不到客户端的状态');
    expect(await toolText(world, 'coach_health')).toContain('当前错误');

    client.failSession = false;
    // 失败过一拍，退避把间隔翻了一倍：等 2 秒才有下一拍，1 秒是不够的（见 `polling.ts`）。
    await vi.advanceTimersByTimeAsync(2000);
    expect(await toolText(world, 'coach_state')).toContain('阶段：大厅');
  });

  it('treats a 404 on the session endpoint as idle, not as an error', async () => {
    const client = new FakeClient();
    client.session404 = true; // 国服空闲大厅：没有活跃对局，session 接口回 404
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('阶段：空闲');
    expect(state).not.toContain('读不到客户端的状态');

    const health = await toolText(world, 'coach_health');
    expect(health).toContain('状态：正常');
    expect(health).not.toContain('当前错误');
  });

  it('keeps reporting a real session error (non-404) as an error', async () => {
    const client = new FakeClient();
    client.failSession = true; // 500 仍该报错，不冒充空闲
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_state')).toContain('读不到客户端的状态');
    expect(await toolText(world, 'coach_health')).toContain('当前错误');
  });

  it('reports a missing lockfile as such rather than as an empty state', async () => {
    const world = makeWorld(new FakeClient(), null);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_state')).toContain('读不到客户端的状态');
    expect(await toolText(world, 'coach_health')).toContain('凭据：没找到');
  });

  it('names the command line as the source when the lockfile is a placeholder', async () => {
    const client = new FakeClient();
    const ctx = {
      id: 'coach',
      cfg: { ...coachDefaults(), enabled: true, pollSeconds: 1 } as CoachConfigSection,
      timezone: 'Asia/Shanghai',
    } as unknown as WorldContext<CoachConfigSection>;
    const world = new CoachWorld(ctx, {
      get: (target, path) => client.get(target, path),
      credentials: async () => ({
        credentials: { ...LOCKFILE, port: 61165, pid: 35168, source: 'command-line', file: '' },
        tried: ['lockfile 没读到（缺失或 0 字节占位）', '进程命令行可用'],
      }),
      presence: async () => ({ client: true, lol: true, tft: false, game: false }),
    });
    started.push(world);
    await world.start(makeHost());

    const health = await toolText(world, 'coach_health');
    expect(health).toContain('进程命令行');
    expect(health).toContain('端口 61165');
    expect(health).not.toContain('secret'); // 口令不进报告
    expect(await toolText(world, 'coach_state')).toContain('阶段：大厅');
  });

  it('waits before looking for the client again when none is found', async () => {
    vi.useFakeTimers();
    const resolver = vi.fn(async () => ({ credentials: null, tried: ['lockfile 没读到（缺失或 0 字节占位）'] }));
    const ctx = {
      id: 'coach',
      cfg: { ...coachDefaults(), enabled: true, pollSeconds: 1, idlePollSeconds: 1 } as CoachConfigSection,
      timezone: 'Asia/Shanghai',
    } as unknown as WorldContext<CoachConfigSection>;
    const world = new CoachWorld(ctx, { credentials: resolver, presence: async () => ({ client: false, lol: false, tft: false, game: false }) });
    started.push(world);
    await world.start(makeHost());
    expect(resolver).toHaveBeenCalledTimes(1);

    // 找一次凭据要起一个外部进程，客户端没开时不能每秒都付这个代价。
    await vi.advanceTimersByTimeAsync(9000);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(await toolText(world, 'coach_health')).toContain('lockfile 没读到');

    await vi.advanceTimersByTimeAsync(2000);
    expect(resolver).toHaveBeenCalledTimes(2);
  });
});

// ── 海克斯三选一：把假日志、假资料表接进真 World ─────────────────────────

const MAYHEM_KEY = deriveKey('c091ef39-359e-5f7a-aba9-c9589ea1ef5e');

/** 按客户端写法造一行日志密文。 */
function logLine(at: string, payload: unknown): string {
  const cipher = createCipheriv('aes-128-cbc', MAYHEM_KEY, MAYHEM_KEY);
  const hex = Buffer.concat([cipher.update(`game-log-> ${JSON.stringify(payload)}`, 'utf8'), cipher.final()]).toString(
    'hex',
  );
  return `[${at}] [info]  ${hex}\n`;
}

/** 现在这一刻的日志时间戳，保证测「新鲜度」时不依赖写死的时间。 */
function nowStamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(
    d.getSeconds(),
  )}.${p(d.getMilliseconds(), 3)}`;
}

function candidates(...names: string[]) {
  return {
    dwSubCmd: 693,
    form: 'game',
    params: {
      astAugments: [0, 1, 2, 3, 4].map((i) => ({ chSpellSlot: 0, szAugmentName: names[i] ?? '' })),
    },
  };
}

const pick = (index: number) => ({ dwSubCmd: 694, form: 'game', params: { dwAugmentIndex: index } });

/** 三张银卡，胜率 59.3 / 56.9 / 50.7，名次 10 / 27 / 154。 */
function fakeAugments() {
  return new AugmentSource({
    fetchJson: async (url: string) =>
      url.includes('gtimg')
        ? [
            { augmentID: 1, name_en: 'ARAM_BluntForce', name_cn: '大力', level: 'kSilver', tooltip: '获得攻击力。' },
            { augmentID: 2, name_en: 'EscapePlan', name_cn: '逃跑计划', level: 'kSilver', tooltip: '低血量时给盾。' },
            { augmentID: 3, name_en: 'VeilOfWarding', name_cn: '防护面纱', level: 'kSilver', tooltip: '格挡一个技能。' },
          ]
        : {
            data: {
              _fieldValues: {
                enc: JSON.stringify({
                  dtstatdate: '20261124',
                  augmentlist:
                    '1_0_0.477_10_0_0.593_10_0#2_0_0.309_27_0_0.569_27_0#3_0_0.076_154_0_0.507_154_0',
                }),
              },
            },
          },
  });
}

function mayhemSession() {
  return { phase: 'InProgress', gameData: { queue: { id: 2400, name: 'ARAM: Mayhem', gameMode: 'KIWI' } } };
}

function augmentEvents(host: WorldHost) {
  const calls = (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls;
  return calls.map(([event]) => event).filter((event) => event.type === AUGMENT_EVENT);
}

describe('海克斯三选一', () => {
  it('joins a game already in progress and reports the round on screen, with names and win rates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding')), 'utf8');

    const client = new FakeClient();
    client.session = mayhemSession();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path, hideAugmentWinRates: false }, fakeAugments());
    started.push(world);
    await world.start(host);

    const events = augmentEvents(host);
    expect(events).toHaveLength(1);
    expect(events[0].text).toContain('位1 大力（银）｜本英雄数据没取到｜全局 胜率 59.3%，第 10 名');
    expect(events[0].text).toContain('位3 防护面纱（银）');
    expect(events[0].text).toContain('全局口径下胜率最高的是 位1');
    expect(events[0].text).not.toContain('位0');
    expect(events[0].meta).toMatchObject({ queueKind: 'mayhem', candidates: ['ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding'] });
  });

  it('pushes once for a later offering, and answers the tool with the same three', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), pick(0)), 'utf8'); // 上一轮的收尾，不该推

    const client = new FakeClient();
    client.session = mayhemSession();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(host);
    expect(augmentEvents(host)).toHaveLength(0);

    appendFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan')), 'utf8');
    appendFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan')), 'utf8'); // 重推那条
    await vi.advanceTimersByTimeAsync(400);

    expect(augmentEvents(host)).toHaveLength(1); // 重推不重复报
    const text = await toolText(world, 'coach_augments');
    expect(text).toContain('位1 大力');
    expect(text).toContain('位2 逃跑计划');
    expect(text).not.toContain('位3');
    expect(text).not.toContain('位0');
  });

  it('reports the pick afterwards instead of an old offering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(
      path,
      logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding')) + logLine(nowStamp(), pick(2)),
      'utf8',
    );

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_augments');
    expect(text).toContain('这一轮已经选过了');
    expect(text).toContain('防护面纱');
    expect(text).toContain('现在没有待选的三张');
  });

  it('keeps the last offering through settling, and clears only back in the lobby', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding')), 'utf8');

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    // 结算阶段：监听保留——这时候正有人想问「刚才那轮选了啥」，一结束就丢只会答「没在对局里」。
    client.session = { phase: 'EndOfGame', gameData: { queue: { id: 2400 } } };
    await vi.advanceTimersByTimeAsync(1000);

    expect(await toolText(world, 'coach_augments')).toContain('位1 大力');
    const settling = await toolText(world, 'coach_state');
    expect(settling).toContain('已结束·结算');
    expect(settling).toContain('结算：');

    // 回到大厅才真的停，并且说清为什么。
    client.session = { phase: 'Lobby' };
    await vi.advanceTimersByTimeAsync(1000);
    const lobby = await toolText(world, 'coach_augments');
    expect(lobby).toContain('现在没有在读三选一');
    expect(lobby).toContain('已回到大厅');
  });

  it('explains why nothing is read when the local log is missing', async () => {
    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: join(tmpdir(), 'definitely-not-here.log') });
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_augments')).toContain('icreate 日志不在');
  });
});

// ── P1：631 的十人名单 ───────────────────────────────────────────────

/** 一份 631 名单：己方 100 两人（含本地），对方 200 一人。英雄名按客户端的百分号编码写。 */
function rosterPayload() {
  return {
    dwSubCmd: 631,
    form: 'game',
    params: {
      astPlayerList: [
        { dwIsLocal: 1, dwNetWorkID: 2, szHeroName: '%5a%65%64', dwTeamID: 100, szCurrentEloRank: 'EMERALD' },
        { dwIsLocal: 0, dwNetWorkID: 3, szHeroName: '%4e%61%61%66%69%72%69', dwTeamID: 100 },
        { dwIsLocal: 0, dwNetWorkID: 4, szHeroName: '%4d%61%6c%70%68%69%74%65', dwTeamID: 200 },
        { dwIsLocal: 0, dwNetWorkID: 5, szHeroName: '', dwTeamID: 200 },
      ],
    },
  };
}

describe('P1 双方英雄', () => {
  it('lists both sides in coach_augments, and never the empty placeholder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(
      path,
      logLine(nowStamp(), rosterPayload()) + logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan')),
      'utf8',
    );

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_augments');
    expect(text).toContain('己方（2）：Zed、Naafiri');
    expect(text).toContain('对方（1）：Malphite');
    expect(text).not.toContain('（0）');
  });

  it('says the roster was not given rather than inventing ten names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce')), 'utf8');

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_augments')).toContain('双方英雄：客户端没给（631 名单还没读到）');
  });

  it('uses the champion table to say how this champion does with each card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(
      path,
      logLine(nowStamp(), rosterPayload()) +
        logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding')),
      'utf8',
    );

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path, hideAugmentWinRates: false }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_augments');
    expect(text).toContain('三选一（Zed）');
    expect(text).toContain('本英雄 胜率 61.2%（612 局）');
    expect(text).toContain('本英雄 胜率 55.0%（210 局，样本偏少）');
    expect(text).toContain('本英雄口径下胜率最高的是 位1');
  });
});

// ── P2：这一局是哪一局 ────────────────────────────────────────────────

describe('P2 对局编号', () => {
  it('names the match and its clock while one is running', async () => {
    const client = new FakeClient();
    client.session = {
      phase: 'InProgress',
      gameData: { gameMode: 'KIWI', gameId: 7451234567, gameTime: 754, queue: { id: 2400 } },
    };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('对局：7451234567，已进行 12:34');
    expect(state).toContain('局内数据：用 coach_live 取');
  });

  it('keeps the idle lobby free of a fake match id', async () => {
    const client = new FakeClient();
    client.session404 = true;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('阶段：空闲');
    expect(state).not.toContain('对局：');
  });
});

// ── M3：赛前建议 ──────────────────────────────────────────────────────

const ARAM_SESSION = {
  phase: 'ChampSelect',
  gameData: { gameMode: 'ARAM', gameId: 7451234567, queue: { id: 450, name: '极地大乱斗' } },
};

const ARAM_SELECT = {
  localPlayerCellId: 1,
  timer: { phase: 'FINALIZATION' },
  benchEnabled: true,
  benchChampions: [{ championId: 157 }],
  myTeam: [
    { cellId: 1, championId: 238 },
    { cellId: 2, championId: 950 },
  ],
  theirTeam: [{ cellId: 5, championId: 54 }],
  actions: [],
};

describe('M3 赛前建议', () => {
  it('pushes once per game in champion select and answers the tool with the same facts', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = ARAM_SESSION;
    client.champSelect = ARAM_SELECT;
    const host = makeHost();
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    const adviceEvents = () =>
      (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === ADVICE_EVENT);

    expect(adviceEvents()).toHaveLength(1);
    expect(String(adviceEvents()[0].text)).toContain('赛前建议（极地大乱斗·可用）');

    const text = await toolText(world, 'coach_advice');
    expect(text).toContain('本地格位：1');
    expect(text).toContain('· 可用（能换上的）（1）：亚索');
    expect(text).toContain('劫 第 12 名');
    expect(text).toContain('位置没给 劫');

    // 换英雄、重开一轮计时都不该再推一次：同一 gameId 只推一次。
    client.champSelect = { ...ARAM_SELECT, benchChampions: [{ championId: 54 }] };
    await vi.advanceTimersByTimeAsync(3000);
    expect(adviceEvents()).toHaveLength(1);
  });

  it('waits for the client to hand out champions before pushing advice', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = ARAM_SESSION;
    // 刚进选人：五格全空、没有备战席、子集端点也还没发。这一刻推出去就是「全员还没选」。
    client.champSelect = {
      localPlayerCellId: 1,
      timer: { phase: 'BAN_PICK' },
      myTeam: [
        { cellId: 0, championId: 0 },
        { cellId: 1, championId: 0 },
      ],
      theirTeam: [],
      actions: [],
    };
    client.subset = [];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, fakeAugments());
    started.push(world);
    await world.start(host);

    const adviceEvents = () =>
      (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === ADVICE_EVENT);

    expect(adviceEvents()).toHaveLength(0);

    // 客户端把这一轮的候选发下来了（新版大乱斗走子集端点，不走 benchChampions）。
    client.subset = [157, 54, 238, 950, 1];
    await vi.advanceTimersByTimeAsync(3000);

    expect(adviceEvents()).toHaveLength(1);
    const text = String(adviceEvents()[0].text);
    expect(text).toContain('赛前建议（极地大乱斗·候选）');
    expect(text).toContain('本轮候选');
    expect(text).toContain('亚索');
    expect(await toolText(world, 'coach_advice')).toContain('· 本轮候选（系统给的）（5）');

    // 选完英雄之后「可用」才到手：换人建议是第二条，键里带阶段名，不会被上一条吞掉。
    // 用一个不在候选里的 id，避免被「候选优先」的去重挡掉。
    client.champSelect = { ...(client.champSelect as Record<string, unknown>), benchChampions: [{ championId: 517 }] };
    await vi.advanceTimersByTimeAsync(3000);
    expect(adviceEvents()).toHaveLength(2);
    const swap = String(adviceEvents()[1].text);
    expect(swap).toContain('赛前建议（极地大乱斗·可用）');
    expect(swap).toContain('· 可用（能换上的）（1）');
  });

  it('pushes one game-over event when the match ends, naming the game that just finished', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'KIWI', gameId: 9001, queue: { id: 2400 } } };
    const host = makeHost();
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    const gameOver = () =>
      (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === GAMEOVER_EVENT);

    expect(gameOver()).toHaveLength(0);

    // 结算阶段客户端不再给 gameId——编号只能来自局内那一拍，这正是要证明的。
    client.session = { phase: 'EndOfGame', gameData: { queue: { id: 2400 } } };
    await vi.advanceTimersByTimeAsync(3000);

    expect(gameOver()).toHaveLength(1);
    const text = String(gameOver()[0].text);
    expect(text).toContain('对局结束');
    expect(text).toContain('9001');
    expect(text).toContain('已结束');

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('对局状态：已结束·结算');
    expect(state).toContain('刚打完的一局');
  });

  it('names the result in the game-over line when the in-match channel saw GameEnd', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 9101, queue: { id: 420 } } };
    const events = [{ EventID: 99, EventName: 'GameEnd', EventTime: 1574, Result: 'Win' }];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: aramLcd(() => events) });
    started.push(world);
    await world.start(host);
    await vi.advanceTimersByTimeAsync(1000);

    // 结算阶段客户端不再给 gameId，也不再给 GameEnd——胜负只能是局内最后一拍冻下来的。
    client.session = { phase: 'EndOfGame', gameData: { queue: { id: 420 } } };
    await vi.advanceTimersByTimeAsync(3000);

    const gameOver = (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === GAMEOVER_EVENT);
    expect(gameOver).toHaveLength(1);
    expect(String(gameOver[0].text)).toContain('这一局赢了（26:14）');
    expect(gameOver[0].meta).toMatchObject({ result: 'win', resultSource: 'lcd', durationSec: 1574 });

    // 页面那一行读短式：「上一局：赢了（26:14） · 局内结束事件」。用长式会读成「上一局：这一局赢了」。
    const page = await panelCall<{ gameState: { result: string; resultLabel: string; resultSource: string } }>(
      world,
      'status',
      'status',
    );
    expect(page.gameState).toMatchObject({ result: 'win', resultLabel: '赢了（26:14）', resultSource: 'lcd' });
  });

  it('fills the result from the end-of-game panel when the last in-match tick missed GameEnd', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 9102, queue: { id: 420 } } };
    client.eogStats = {
      gameLength: 1_234_000,
      participants: [
        { summonerName: '打野#1122', teamId: 100 },
        { summonerName: '另一位#3344', teamId: 200 },
      ],
      teams: [
        { teamId: 100, win: 'Fail' },
        { teamId: 200, win: 'Win' },
      ],
    };
    // 局内只给名单与自己是谁，`eventdata` 里没有 GameEnd——这正是要补的那种局。
    const lcd = new LcdClient({
      get: async (path: string) => {
        if (path.endsWith('playerlist')) {
          return [
            { summonerName: '打野#1122', championName: 'Zed', team: 'ORDER' },
            { summonerName: '另一位#3344', championName: 'Yasuo', team: 'CHAOS' },
          ];
        }
        if (path.endsWith('activeplayername')) return '打野#1122';
        if (path.endsWith('eventdata')) return { Events: [] };
        if (path.endsWith('allgamedata')) return { gameData: { gameTime: 1200 } };
        throw new Error(`${path} answered 404`);
      },
    });
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd });
    started.push(world);
    await world.start(host);
    await vi.advanceTimersByTimeAsync(1000);

    client.session = { phase: 'EndOfGame', gameData: { queue: { id: 420 } } };
    await vi.advanceTimersByTimeAsync(3000);

    const gameOver = (host.pushEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === GAMEOVER_EVENT);
    expect(gameOver).toHaveLength(1);
    expect(String(gameOver[0].text)).toContain('这一局输了（20:34）');
    expect(gameOver[0].meta).toMatchObject({ result: 'loss', resultSource: 'eog' });
    // 同一句短式：健康检查里也不再套一层「这一局」。
    expect(await toolText(world, 'coach_health')).toContain('上一局胜负：输了（20:34），来源 结算面板');
    // 赛后一页：一局只推一次，正文是四段而不是一句状态。
    const resultEvents = eventsOf(host, RESULT_EVENT);
    expect(resultEvents).toHaveLength(1);
    expect(String(resultEvents[0].text)).toContain('结果：这一局输了（20:34）');
    expect(String(resultEvents[0].text)).toContain('双方：');
    expect(resultEvents[0].meta).toMatchObject({ outcome: 'loss', panel: true });
    const page = await toolText(world, 'coach_result');
    expect(page).toContain('结果：这一局输了（20:34）');
    expect(page).toContain('我：结算面板没给数据');
    // 不重复推：再走几拍仍只有一条。
    await vi.advanceTimersByTimeAsync(4000);
    expect(eventsOf(host, RESULT_EVENT)).toHaveLength(1);
  });

  it('does not write a post-game page for a remake, but says why', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 9103, queue: { id: 420 } } };
    client.eogStats = {
      gameLength: 120_000,
      participants: [
        { summonerName: '打野#1122', teamId: 100 },
        { summonerName: '另一位#3344', teamId: 200 },
      ],
      teams: [
        { teamId: 100, win: 'Fail' },
        { teamId: 200, win: 'Win' },
      ],
    };
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: new LcdClient({ get: async () => { throw new Error('404'); } }) });
    started.push(world);
    await world.start(host);
    await vi.advanceTimersByTimeAsync(1000);

    client.session = { phase: 'EndOfGame', gameData: { queue: { id: 420 } } };
    await vi.advanceTimersByTimeAsync(3000);

    // 「对局结束」照常推，复盘不推。
    expect(eventsOf(host, GAMEOVER_EVENT)).toHaveLength(1);
    expect(eventsOf(host, RESULT_EVENT)).toHaveLength(0);
    expect(await toolText(world, 'coach_result')).toContain('重开（02:00），不做复盘');
    expect(await toolText(world, 'coach_health')).toContain('重开（02:00），不做复盘');
  });

  it('lists the draft and the lane board for ranked', async () => {
    const client = new FakeClient();
    client.session = { phase: 'ChampSelect', gameData: { gameMode: 'CLASSIC', gameId: 99, queue: { id: 420 } } };
    client.champSelect = {
      localPlayerCellId: 0,
      timer: { phase: 'BAN_PICK' },
      bans: { myTeamBans: [1], theirTeamBans: [157] },
      myTeam: [{ cellId: 0, championId: 238, assignedPosition: 'MIDDLE' }],
      theirTeam: [{ cellId: 5, championId: 54, assignedPosition: 'TOP' }],
      actions: [],
    };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_advice');
    expect(text).toContain('中单 劫');
    expect(text).toContain('对方');
    expect(text).toContain('禁用：己方 安妮；对方 亚索');
    // 峡谷榜接上以后，这里给的是分路榜与禁用参考，不再是「没有可信源」。
    expect(text).toContain('峡谷英雄榜（中路榜，不是指令）');
    expect(text).toContain('数据：101 峡谷英雄榜');
    // 大乱斗榜的名次措辞不该出现在峡谷这一档。
    expect(text).not.toContain('在大乱斗排第');
  });

  it('passes a champion name through to the board', async () => {
    const client = new FakeClient();
    client.session = ARAM_SESSION;
    client.champSelect = { ...ARAM_SELECT, benchChampions: [] };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const tool = world.tools().find((decl) => decl.name === 'coach_advice')!;
    const text = String(await tool.handler({ champion: 'Yasuo' }, {} as never));
    expect(text).toContain('你问的英雄：亚索 在大乱斗排第 3 名');
  });

  it('says the client is unreachable instead of giving advice anyway', async () => {
    const client = new FakeClient();
    client.session404 = true;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_advice')).toContain('现在不在选人阶段');
  });
});

// ── M7：局内数据 ──────────────────────────────────────────────────────

function liveClient() {
  return new LcdClient({
    get: async (path: string) => {
      if (path.endsWith('allgamedata')) {
        return { gameData: { gameTime: 754, mapName: "Summoner's Rift", gameMode: 'CLASSIC' } };
      }
      if (path.endsWith('activeplayer')) {
        return {
          summonerName: '水映',
          currentGold: 900,
          level: 9,
          championStats: { attackDamage: 150 },
          abilities: { Q: { abilityLevel: 5 }, W: { abilityLevel: 3 } },
        };
      }
      if (path.endsWith('playerlist')) {
        return [
          { team: 'ORDER', position: 'MIDDLE', championName: 'Zed', summonerName: '水映', level: 9, scores: {}, items: [] },
          { team: 'CHAOS', position: 'MIDDLE', championName: 'Yasuo', summonerName: 'x', level: 9, scores: {}, items: [] },
        ];
      }
      return { Events: [{ EventID: 1, EventName: 'DragonKill', EventTime: 320, DragonType: 'Fire' }] };
    },
  });
}

describe('M7 局内数据', () => {
  it('answers coach_live with both sides and the objective clock', async () => {
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 5, queue: { id: 420 } } };
    const world = makeWorld(client, LOCKFILE, {}, fakeAugments(), { lcd: liveClient() });
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_live');
    expect(text).toContain('对局 12:34');
    expect(text).toContain('我：金币 900，9 级');
    expect(text).toContain('己方（1 人）');
    expect(text).toContain('对方（1 人）');
    expect(text).toContain('小龙（火）');
  });

  it('reports no in-match API rather than zeros when no game is running', async () => {
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_live')).toContain('局内数据取不到');
  });
});

// ── R2：英雄推荐 ──────────────────────────────────────────────────────

describe('R2 英雄推荐', () => {
  it('puts my whole pool on the page in ARAM champion select, with the board evidence', async () => {
    const client = new FakeClient();
    client.session = ARAM_SESSION;
    client.champSelect = ARAM_SELECT;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_advice');
    expect(text).toContain('我方可选（大乱斗赛前看不到对面，这里只有我方）');
    expect(text).toContain('· 我当前：劫');
    expect(text).toContain('· 可用（能换上的）（1）：亚索');
    expect(text).toContain('· 队友手上的（1）：纳亚菲利');
    expect(text).toContain('1. 亚索 第 3 名');
    expect(text).toContain('快照 2026-11-26');
  });

  it('gives the lane board during the draft and keeps every win rate out of it', async () => {
    const client = new FakeClient();
    client.session = { phase: 'ChampSelect', gameData: { gameMode: 'CLASSIC', gameId: 99, queue: { id: 420 } } };
    client.champSelect = {
      localPlayerCellId: 0,
      timer: { phase: 'BAN_PICK' },
      bans: { myTeamBans: [1], theirTeamBans: [157] },
      myTeam: [
        { cellId: 0, championId: 238, assignedPosition: 'MIDDLE' },
        { cellId: 1, championId: 0, assignedPosition: 'TOP' },
      ],
      theirTeam: [{ cellId: 5, championId: 54, assignedPosition: 'TOP' }],
      actions: [],
    };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_advice');
    // BP 中间不给阵容分析：双方还没锁完，那时说结构只能是「己方还没选人」。
    expect(text).not.toContain('阵容分析');
    expect(text).toContain('还没定人的位置：上单');
    // 峡谷现在有 101 的分路榜：胜率与禁用率都来自这一份，并且带快照日与退版说明。
    expect(text).toContain('峡谷英雄榜（中路榜，不是指令）');
    expect(text).toContain('你现在这个 劫：中路榜第 44 名');
    expect(text).toContain('还没被禁、也还没被选的榜上最强三个');
    expect(text).toContain('数据：101 峡谷英雄榜 16.23');
    // 已经禁掉的（1 / 157）不该出现在「还没被禁」的名单里。
    const lists = text.split('\n').filter((line) => line.includes('还没被禁'));
    expect(lists.join('\n')).not.toContain('安妮');
    expect(lists.join('\n')).not.toContain('亚索');
    // 只给名单与名次，不给动作指令（R2.4）。
    for (const word of ['禁掉', '应该禁', '你必须', '选它']) expect(text).not.toContain(word);
  });

  it('pushes the line-up analysis once, between the draft and the loading screen', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'ChampSelect', gameData: { gameMode: 'CLASSIC', gameId: 4242, queue: { id: 420 } } };
    const picks = [238, 54, 222, 1, 412];
    client.champSelect = {
      localPlayerCellId: 0,
      timer: { phase: 'FINALIZATION' },
      bans: { myTeamBans: [], theirTeamBans: [] },
      myTeam: picks.map((championId, index) => ({ cellId: index, championId, assignedPosition: ['MIDDLE', 'TOP', 'BOTTOM', 'JUNGLE', 'UTILITY'][index] })),
      theirTeam: [157, 950].map((championId, index) => ({ cellId: 5 + index, championId, assignedPosition: ['MIDDLE', 'JUNGLE'][index] })),
      actions: [...picks, 157, 950].map((championId, index) => [
        { actorCellId: index, championId, type: 'pick', completed: true, isAllyAction: index < 5 },
      ]),
    };
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, {
      lcd: riftLcd(() => [{ EventID: 1, EventName: 'GameStart', EventTime: 5 }]),
    });
    started.push(world);
    await world.start(host);

    const adviceTexts = (): string[] => eventsOf(host, ADVICE_EVENT).map((event) => String(event.text));
    // 选人阶段不推「BP 已结束」那一条：它要等双方都锁完才有意义。
    expect(adviceTexts().some((text) => text.includes('BP 已结束'))).toBe(false);

    // BP 结束 → 载入：会话已经读不到了，分析用的是离开选人时留下的那一份。
    client.session = { phase: 'GameStart', gameData: { gameMode: 'CLASSIC', gameId: 4242, queue: { id: 420 } } };
    client.champSelect = null;
    await vi.advanceTimersByTimeAsync(3000);

    const lineup = adviceTexts().filter((text) => text.includes('BP 已结束'));
    expect(lineup).toHaveLength(1);
    expect(lineup[0]).toContain('BP 已结束');
    expect(lineup[0]).toContain('双方已选');

    // 同一份事实用 `coach_advice` 问也答得出来：载入阶段会话已关，靠缓存的 finalSelect。
    const advice = await toolText(world, 'coach_advice');
    expect(advice).toContain('阵容分析（按客户端职业标签统计');
    expect(advice).toContain('己方 5 人已选');

    // 同一局不再推第二次。
    await vi.advanceTimersByTimeAsync(4000);
    expect(adviceTexts().filter((text) => text.includes('BP 已结束'))).toHaveLength(1);
  });

  it('names both sides’ best ranks in coach_live during an ARAM match', async () => {
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'ARAM', gameId: 5, queue: { id: 450 } } };
    const lcd = new LcdClient({
      get: async (path: string) => {
        if (path.endsWith('allgamedata')) return { gameData: { gameTime: 300, mapName: 'Map12' } };
        if (path.endsWith('activeplayer')) return { summonerName: '水映', currentGold: 500 };
        if (path.endsWith('playerlist')) {
          return [
            { team: 'ORDER', championName: 'Zed', summonerName: '水映', level: 9, scores: {}, items: [] },
            { team: 'CHAOS', championName: 'Yasuo', summonerName: 'x', level: 9, scores: {}, items: [] },
          ];
        }
        return { Events: [] };
      },
    });
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd });
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_live');
    expect(text).toContain('强度（大乱斗榜 16.23）');
    expect(text).toContain('己方最好的：劫 第 12 名');
    expect(text).toContain('对方最好的：亚索 第 3 名');
    expect(text).toContain('名次差 9 位');
  });
});

// ── R1：自动接受 ──────────────────────────────────────────────────────

const READY_CHECK = { phase: 'ReadyCheck', gameData: { gameMode: 'CLASSIC', queue: { id: 420 } } };

describe('R1 自动接受', () => {
  it('posts nothing while the switch is off', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = READY_CHECK;
    const post = vi.fn(async () => null);
    const world = makeWorld(client, LOCKFILE, {}, undefined, { post });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(5000);

    expect(post).not.toHaveBeenCalled();
    expect(await toolText(world, 'coach_health')).toContain('自动接受：关着');
  });

  it('waits the configured delay, then presses accept once per ready check', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = READY_CHECK;
    const post = vi.fn(async (_credentials: ClientCredentials, _path: string) => null);
    const world = makeWorld(client, LOCKFILE, { autoAccept: true, autoAcceptDelaySeconds: 2 }, undefined, { post });
    started.push(world);
    await world.start(makeHost());

    expect(post).not.toHaveBeenCalled(); // 还没到点
    await vi.advanceTimersByTimeAsync(2000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toBe(READY_CHECK_ACCEPT_PATH);

    // 之后还有几轮轮询都停在 ReadyCheck，不能重复点。
    await vi.advanceTimersByTimeAsync(4000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(await toolText(world, 'coach_health')).toContain('自动接受：开，延迟 2 秒');
  });

  it('presses accept from the ready-check endpoint when gameflow never says ReadyCheck', async () => {
    // 云顶独立版实测：phase 恒为 None、session 404，接受与否只能看这个端点。
    vi.useFakeTimers();
    const client = new FakeClient();
    client.phase = 'None';
    client.session404 = true;
    client.readyCheck = { state: 'InProgress', playerResponse: 'None', timer: 8 };
    const post = vi.fn(async (_credentials: ClientCredentials, _path: string) => null);
    const world = makeWorld(client, LOCKFILE, { autoAccept: true }, undefined, { post });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(2000);

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toBe(READY_CHECK_ACCEPT_PATH);
  });

  it('does not press accept for a check somebody already answered', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.phase = 'None';
    client.session404 = true;
    client.readyCheck = { state: 'InProgress', playerResponse: 'Accepted', timer: 8 };
    const post = vi.fn(async () => null);
    const world = makeWorld(client, LOCKFILE, { autoAccept: true }, undefined, { post });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(4000);

    expect(post).not.toHaveBeenCalled();
  });

  it('cancels the pending accept when the phase moves on', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = READY_CHECK;
    const post = vi.fn(async () => null);
    const world = makeWorld(client, LOCKFILE, { autoAccept: true, autoAcceptDelaySeconds: 5 }, undefined, { post });
    started.push(world);
    await world.start(makeHost());

    // 手动接受 / 拒绝都会让阶段离开 ReadyCheck，这时排着的那一次必须作废。
    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 11, queue: { id: 420 } } };
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(post).not.toHaveBeenCalled();
  });

  it('reports a failed press instead of retrying it every poll', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = READY_CHECK;
    const post = vi.fn(async () => {
      throw new Error('accept answered 500');
    });
    const world = makeWorld(client, LOCKFILE, { autoAccept: true }, undefined, { post });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4000);

    expect(post).toHaveBeenCalledTimes(1); // 失败不自动重试
    const health = await toolText(world, 'coach_health');
    expect(health).toContain('点接受失败');
    expect(health).toContain('answered 500');
  });
});

// ── M6.6：合规模式 ────────────────────────────────────────────────────

describe('M6.6 合规模式', () => {
  it('hides every augment win rate and rank when the switch is on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan')), 'utf8');

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path, hideAugmentWinRates: true }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_augments');
    expect(text).toContain('合规模式：不显示胜率与名次');
    expect(text).not.toContain('胜率 59.3%');
    expect(text).not.toContain('第 10 名');
    expect(await toolText(world, 'coach_health')).toContain('合规模式，已隐藏');
  });

  it('keeps the win rates for local use when the switch is off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce')), 'utf8');

    const client = new FakeClient();
    client.session = mayhemSession();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path, hideAugmentWinRates: false }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_augments')).toContain('胜率');
    expect(await toolText(world, 'coach_health')).toContain('本机自用');
  });
});

// ── M5：云顶阵容与牌库 ────────────────────────────────────────────────

/** metatft 的离线替身：一套 8000 局的阵容，够过样本门槛。 */
function fakeMetatft() {
  return new MetatftSource({
    fetchJson: async (url: string) => {
      if (url.includes('comps_stats')) {
        return { results: [{ cluster: '', places: [999_999] }, { cluster: '426001', places: [1000, 1200, 1300, 1200, 1100, 900, 800, 500] }] };
      }
      if (url.endsWith('comps_data')) {
        return {
          results: {
            data: {
              tft_set: 'TFTSet18',
              cluster_details: {
                '426001': { units_string: 'DA_18_Cassiopeia, DA_18_Lillia', traits_string: 'DA_18_Defender_3' },
              },
            },
            games: {},
          },
          updated: 1_795_685_605_658,
          tft_set: 'TFTSet18',
          queue_id: 1100,
        };
      }
      return { results: { '426001': { augments: [{ id: 'DA_BoxingLessons', tier: 'S' }] } } };
    },
  });
}

/** 云顶静态资料的离线替身：只留断言要用的两个弈子与一个羁绊。 */
function fakeTftStatic() {
  return new TftStaticSource({
    fetchJson: async () => ({
      sets: {
        '18': {
          name: 'Set10',
          champions: [
            { apiName: 'DA_18_Cassiopeia', name: '卡西奥佩娅', cost: 3, traits: [] },
            { apiName: 'DA_18_Lillia', name: '莉莉娅', cost: 4, traits: [] },
          ],
          traits: [{ apiName: 'DA_18_Defender', name: '守卫' }],
        },
      },
    }),
  });
}

async function toolArgs(world: CoachWorld, name: string, args: Record<string, unknown>): Promise<string> {
  const tool = world.tools().find((decl) => decl.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return String(await tool.handler(args, {} as never));
}

describe('M5 云顶阵容', () => {
  const TFT_SESSION = { phase: 'Lobby', gameData: { gameMode: 'TFT', queue: { id: 1100 } } };

  it('answers the comp board with units, costs, traits and augment tiers', async () => {
    const client = new FakeClient();
    client.session = TFT_SESSION;
    client.tftRank = { queueMap: { RANKED_TFT: { tier: 'MASTER', division: 'I', leaguePoints: 42 } } };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_tft_comps');
    expect(text).toContain('云顶阵容（云顶排位，Set 18，近 3 天，MASTER 及以上）');
    expect(text).toContain('弈子：卡西奥佩娅（3 费）、莉莉娅（4 费）');
    expect(text).toContain('羁绊：守卫 3');
    expect(text).toContain('强化档位：S BoxingLessons');
    expect(text).not.toContain('DA_18'); // 全部落到中文名
    expect(text).toContain('来源：');
  });

  it('falls back to all tiers and says the client gave none', async () => {
    const client = new FakeClient();
    client.session = TFT_SESSION;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_tft_comps');
    expect(text).toContain('全部段位');
    expect(text).toContain('段位：客户端没给云顶段位');
  });

  it('refuses outside a TFT queue instead of showing another mode’s board', async () => {
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_tft_comps')).toContain('现在不是云顶队列');
  });

  it('counts the pool from what the player typed, and says no odds table is configured', async () => {
    const client = new FakeClient();
    client.session = TFT_SESSION;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const text = await toolArgs(world, 'coach_tft_pool', { champion: '卡西奥佩娅', owned: 2 });
    expect(text).toContain('牌库（Set 18，3 费）：卡西奥佩娅');
    expect(text).toContain('总张数：18');
    expect(text).toContain('剩余 16 张');
    expect(text).toContain('命中率：没有商店概率表');
  });

  it('computes a hit chance once an odds table is configured', async () => {
    const client = new FakeClient();
    client.session = TFT_SESSION;
    const world = makeWorld(client, LOCKFILE, { tftShopOdds: '{"8":[0.18,0.25,0.32,0.22,0.03]}' });
    started.push(world);
    await world.start(makeHost());

    const text = await toolArgs(world, 'coach_tft_pool', { champion: 'DA_18_Cassiopeia', owned: 0, level: 8 });
    expect(text).toContain('8 级商店（5 格）至少出现 1 张：');
    expect(text).toMatch(/至少出现 1 张：\d+\.\d%/);
  });

  it('says which champion it does not know', async () => {
    const client = new FakeClient();
    client.session = TFT_SESSION;
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    expect(await toolArgs(world, 'coach_tft_pool', { champion: '不存在的弈子' })).toContain('资料表里没有');
  });
});

// ── 设置面板与页面时间 ────────────────────────────────────────────────

/** 按宿主的方式调本页的数据面：panel + method + args。 */
async function panelCall<T>(world: CoachWorld, panel: string, method: string, args: unknown[] = []): Promise<T> {
  const invoke = world.webUi().invoke;
  if (!invoke) throw new Error('这个 World 没有数据面');
  return (await invoke(panel, method, args)) as T;
}

describe('设置面板', () => {
  it('declares both panels, so the page has somewhere to put the switches', () => {
    const world = makeWorld(new FakeClient());
    const ids = world.webUi().panels?.map((panel) => panel.id) ?? [];
    expect(ids).toEqual(['status', 'config']);
  });

  it('reads the switches the config section actually holds', async () => {
    const world = makeWorld(new FakeClient(), LOCKFILE, { autoAccept: true, autoAcceptDelaySeconds: 4 });
    const state = await panelCall<Record<string, unknown>>(world, 'config', 'read');
    expect(state.autoAccept).toBe(true);
    expect(state.autoAcceptDelaySeconds).toBe(4);
    expect(state.autoAcceptDelayMax).toBe(10);
    // 2026-12-02 起默认就是合规模式（对外分发）；这条同时钉住产品默认值。
    expect(state.hideAugmentWinRates).toBe(true);
    expect(state.mayhem).toBe(true);
    expect(state.onlineTables).toBe(true);
    // 页面需要的个性化项：档位、按线覆盖、读取频率。
    expect(state.voiceLevel).toBe('normal');
    expect(state.pollSeconds).toBe(1);
    expect(state.pollSecondsMin).toBe(1);
    expect(state.pollSecondsMax).toBe(30);
    // 选项与文案由服务端给：页面不另抄一份档位表。
    expect(state.voiceLevelOptions).toEqual([
      { value: 'off', label: '关（只留阶段与结束）' },
      { value: 'quiet', label: '安静（只留三选一与赛果）' },
      { value: 'normal', label: '正常' },
      { value: 'chatty', label: '话多（静默窗口减半）' },
    ]);
    expect((state.voiceLineOptions as unknown[])[0]).toEqual({ value: '', label: '跟随总档位' });
    expect(state.voiceEffective).toBe('峡谷 正常｜大乱斗 正常｜云顶 正常');
    // 野区计时已撤回：页面上不再有规则表与资源提醒这两项。
    expect(state.objectiveRules).toBeUndefined();
    expect(state.objectiveCallout).toBeUndefined();
    expect(state.dropped).toEqual([]);
  });

  it('writes a switch into the section and answers with the state after the write', async () => {
    const world = makeWorld(new FakeClient());
    const state = await panelCall<Record<string, unknown>>(world, 'config', 'save', [{ autoAccept: true }]);
    expect(state.autoAccept).toBe(true);
    // 回读也必须是新值——页面不能拿旧值覆盖回去。
    expect((await panelCall<Record<string, unknown>>(world, 'config', 'read')).autoAccept).toBe(true);
  });

  it('clamps the delay to the same 0–10 the config file allows', async () => {
    const world = makeWorld(new FakeClient());
    expect((await panelCall<Record<string, unknown>>(world, 'config', 'save', [{ autoAcceptDelaySeconds: 99 }])).autoAcceptDelaySeconds).toBe(10);
    expect((await panelCall<Record<string, unknown>>(world, 'config', 'save', [{ autoAcceptDelaySeconds: -3 }])).autoAcceptDelaySeconds).toBe(0);
    // 小数按秒取整，不把 2.5 这种值写进配置。
    expect((await panelCall<Record<string, unknown>>(world, 'config', 'save', [{ autoAcceptDelaySeconds: 2.5 }])).autoAcceptDelaySeconds).toBe(3);
  });

  it('writes the voice level, keeps the per-line overrides, and clears one with an empty string', async () => {
    const world = makeWorld(new FakeClient(), LOCKFILE, { voiceAram: 'quiet' });
    const chatty = await panelCall<{ voiceLevel: string; voiceAram: string; voiceEffective: string }>(world, 'config', 'save', [
      { voiceLevel: 'chatty' },
    ]);
    expect(chatty.voiceLevel).toBe('chatty');
    // 覆盖还在：改总档位不该顺手清掉某一行的例外。
    expect(chatty.voiceAram).toBe('quiet');
    expect(chatty.voiceEffective).toBe('峡谷 话多｜大乱斗 安静｜云顶 话多');

    const followed = await panelCall<{ voiceAram: string; voiceEffective: string }>(world, 'config', 'save', [{ voiceAram: '' }]);
    expect(followed.voiceAram).toBe('');
    expect(followed.voiceEffective).toBe('峡谷 话多｜大乱斗 话多｜云顶 话多');
  });

  it('clamps the read interval to 1–30 and re-arms the timer instead of waiting for a restart', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client, LOCKFILE, { pollSeconds: 1 });
    started.push(world);
    await world.start(makeHost());
    const before = client.count('/lol-gameflow/v1/session');

    const state = await panelCall<{ pollSeconds: number }>(world, 'config', 'save', [{ pollSeconds: 999 }]);
    expect(state.pollSeconds).toBe(30);
    // 按新的间隔排拍：3 秒里不该有第二拍，8 秒后必须有一拍。
    // 大厅没有活局，实际生效的是待机档，所以两个键一起改才等于「节奏变成 8 秒」。
    await panelCall(world, 'config', 'save', [{ pollSeconds: 8, idlePollSeconds: 8 }]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(client.count('/lol-gameflow/v1/session')).toBe(before);
    await vi.advanceTimersByTimeAsync(5100);
    expect(client.count('/lol-gameflow/v1/session')).toBe(before + 1);
  });

  it('names the keys it refused instead of dropping them silently', async () => {
    const world = makeWorld(new FakeClient());
    const state = await panelCall<{ dropped: string[] }>(world, 'config', 'save', [
      { voiceLevel: 'loud', pollSeconds: 'soon', tftShopOdds: 42 },
    ]);
    // 页面要能说「这条没写进去」：静默丢弃会让页面留着旧值却报「已保存」。
    expect(state.dropped).toEqual(['voiceLevel', 'pollSeconds']);
  });

  it('no longer answers with a rule-table state: the page has no such section', async () => {
    const world = makeWorld(new FakeClient());
    const state = await panelCall<Record<string, unknown>>(world, 'config', 'save', [{ objectiveRules: '{oops' }]);
    // 老配置里可能还留着这个键，但页面不再读写它，也不该报「已保存」。
    expect(state.objectiveRulesKind).toBeUndefined();
    expect((configOf(world) as unknown as Record<string, unknown>).objectiveRules).toBeUndefined();
  });

  it('keeps the keys that are not a switch out of the form', async () => {
    const world = makeWorld(new FakeClient(), LOCKFILE, { autoAcceptDelaySeconds: 1 });
    const state = await panelCall<Record<string, unknown>>(world, 'config', 'save', [
      { lockfile: 'C://somewhere', autoAcceptDelaySeconds: 'abc' },
    ]);
    // 安装路径与概率表仍归配置文件；类型不对的延迟不进配置，并且被点名。
    expect(configOf(world).lockfile).toBe('');
    expect(state.autoAcceptDelaySeconds).toBe(1);
    expect(state.dropped).toEqual(['autoAcceptDelaySeconds']);
  });

  it('cancels a scheduled accept the moment the switch is turned off', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = READY_CHECK;
    const post = vi.fn(async (_credentials: ClientCredentials, _path: string) => null);
    const world = makeWorld(client, LOCKFILE, { autoAccept: true, autoAcceptDelaySeconds: 5 }, undefined, { post });
    started.push(world);
    await world.start(makeHost());

    // 还没到点，先关掉开关；排着的那一次必须作废，而不是等到第 5 秒照点。
    await panelCall(world, 'config', 'save', [{ autoAccept: false }]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('空闲大厅的队列文案', () => {
  it('says the queue number is missing instead of printing "队列 null"', async () => {
    const client = new FakeClient();
    // 国服空闲大厅的 session：phase = None，gameData.queue 是个空对象，没有 id。
    client.session = { phase: 'None', gameData: { queue: {} } };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const state = await panelCall<{ client: { queue: string; queueKind: string } }>(world, 'status', 'status');
    expect(state.client.queue).toBe('队列号没给');
    expect(state.client.queueKind).toBe('other');
  });
});

describe('页面时间', () => {
  it('gives the page local wall-clock time, not a slice of the UTC string', async () => {
    const world = makeWorld(new FakeClient());
    const state = await panelCall<Record<string, unknown>>(world, 'status', 'status');
    const at = String(state.at);
    const label = String(state.atLabel);

    // `at` 仍是可解析的 UTC 瞬间，供程序用。
    expect(at).toMatch(/Z$/);
    // 页面印的是 ctx.timezone（Asia/Shanghai）的墙钟：8 小时偏移，绝不等于 UTC 切片。
    expect(label).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(label).not.toBe(at.slice(11, 19));
    const expected = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(at));
    expect(label).toBe(expected);
  });
});

// ── 云顶对局：客户端不给 gameMode ────────────────────────────────────

describe('云顶对局（客户端不给 gameMode）', () => {
  /** 国服 16.23 实测：gameData 只有 gameId / queue / 双方玩家，没有 gameMode。 */
  function tftClient(): FakeClient {
    const client = new FakeClient();
    client.queues = [
      {
        id: 1210,
        name: '云顶之弈 (英雄联盟传奇 恭喜发财)',
        type: 'CHONCC_TREASURE_TFT',
        gameSelectModeGroup: 'kTeamfightTactics',
        isRanked: false,
        gameMode: 'TFT',
      },
    ];
    client.session = {
      phase: 'InProgress',
      gameData: { gameId: 901148041632, queue: { id: 1210, name: '云顶之弈 (英雄联盟传奇 恭喜发财)' } },
    };
    return client;
  }

  it('names the mode from the queue catalogue instead of answering 未识别', async () => {
    const world = makeWorld(tftClient());
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('模式：云顶之弈');
    expect(state).toContain('云顶其他');
    expect(state).not.toContain('模式：未识别');
  });

  it('sends the person to the TFT tools instead of offering the rift live feed', async () => {
    const world = makeWorld(tftClient());
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).not.toContain('coach_live');
    expect(state).toContain('coach_tft_comps');

    const live = await toolText(world, 'coach_live');
    expect(live).toContain('coach_tft_comps');
    // 没去读 2999，也没把峡谷口径的数字端上来。
    expect(live).not.toContain('2999');
  });
});

// ── TFT 独立版：不写 gameflow，只能读在线状态 ──────────────────────────

describe('TFT 独立版（gameflow 恒为 None）', () => {
  /** 实测形态：session 404、phase None，只有进程在、只有 presence 会说在不在打。 */
  function tftOnly(): FakeClient {
    const client = new FakeClient();
    client.phase = 'None';
    client.session404 = true;
    return client;
  }

  const tftUp = async () => ({ client: true, lol: true, tft: true, game: false });

  it('reports the match from the presence while gameflow says None', async () => {
    const client = tftOnly();
    client.chatMe = { lol: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: '1100', gameId: '901148277421' } };
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp });
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('云顶：局内');
    expect(state).toContain('云顶排位');
    // 云顶局内不给峡谷口径的数据，指向 TFT 工具。
    expect(state).toContain('coach_tft_comps');
  });

  it('does not call the lobby a match just because the last queue id is still attached', async () => {
    const client = tftOnly();
    client.chatMe = { lol: { gameStatus: 'outOfGame', gameMode: 'KIWI', queueId: '2400', gameId: '901148277421' } };
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp });
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('云顶：大厅');
    expect(state).not.toContain('云顶：局内');
  });

  it('trusts the TFT log over the presence, which stays outOfGame in a real match', async () => {
    // 实测：进了局内 `lol.gameStatus` 仍是 outOfGame，只有日志的 LobbyState 说的是真话。
    const client = tftOnly();
    client.chatMe = { lol: { gameStatus: 'outOfGame', gameMode: 'KIWI', queueId: '2400', gameId: '901148277421' } };
    const log: TftLogFacts = {
      at: new Date().toISOString(),
      firstAt: null,
      lobbyState: 'ingame',
      phase: 'combat',
      queueId: 6080,
      queueName: '自然之力 恭喜发财 (BETA)',
      afkCheck: false,
      afkAt: null,
      choiceCount: 0,
      choiceAt: null,
      choiceEvent: '',
      ageMs: 1000,
    };
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp, tftLog: () => log });
    started.push(world);
    await world.start(makeHost());

    const state = await toolText(world, 'coach_state');
    expect(state).toContain('云顶：局内');
    expect(state).toContain('LobbyState=ingame');
    expect(state).toContain('恭喜发财');
    expect(state).toContain('战斗阶段');
    expect(state).not.toContain('云顶：大厅');
  });

  it('says the process is up but the status cannot be read, instead of guessing', async () => {
    const client = tftOnly();
    client.chatMe = {};
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp });
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_state')).toContain('在线状态读不到');
  });

  it('leaves the line out entirely when TFT is not running', async () => {
    const client = tftOnly();
    const world = makeWorld(client, LOCKFILE);
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_state')).not.toContain('云顶：');
  });

  it('puts the same answer in the panel status', async () => {
    const client = tftOnly();
    client.chatMe = { lol: { gameStatus: 'inGame', gameMode: 'KIWI', queueId: '1090', gameId: '1' } };
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp });
    started.push(world);
    await world.start(makeHost());

    const status = await panelCall<Record<string, unknown>>(world, 'status', 'status');
    const tft = status.tft as Record<string, unknown>;
    expect(tft.kind).toBe('ingame');
    expect(String(tft.line)).toContain('云顶：局内');
  });
});

// ── 云顶线：它不写 gameflow，播报与局末一页都从日志与局末统计来（TF3–TF6） ──

describe('云顶线（TF3–TF6）', () => {
  const tftUp = async () => ({ client: true, lol: true, tft: true, game: false });

  /** 实测形态：session 404、phase None，只有 TFT 进程在。 */
  function tftOnly(): FakeClient {
    const client = new FakeClient();
    client.phase = 'None';
    client.session404 = true;
    client.chatMe = { lol: { gameStatus: 'outOfGame' } };
    return client;
  }

  const LOG_BASE = '2026-11-26T14:10:00.000Z';

  function log(over: Partial<TftLogFacts> = {}): TftLogFacts {
    return {
      at: LOG_BASE,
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

  const momentsOf = (host: WorldHost) => eventsOf(host, MOMENT_EVENT).map((event) => ({
    text: String(event.text),
    meta: (event.meta ?? {}) as Record<string, unknown>,
  }));

  it('进局说一句：承认看不到棋盘，并留一个问句；下一拍不重播', async () => {
    vi.useFakeTimers();
    const client = tftOnly();
    const current = log();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp, tftLog: () => current });
    started.push(world);
    await world.start(host);

    const said = momentsOf(host);
    expect(said).toHaveLength(1);
    expect(said[0].text).toContain('我看不到你的棋盘');
    expect(said[0].meta.ask).toBe('这局打算走哪套？');
    expect(said[0].meta.line).toBe('tft');

    await vi.advanceTimersByTimeAsync(4000);
    expect(momentsOf(host)).toHaveLength(1);
  });

  it('确认框只提醒，不说「我替你点了」', async () => {
    const client = tftOnly();
    const current = log({
      lobbyState: 'matchmaking',
      phase: '',
      afkCheck: true,
      afkAt: '2026-11-26T14:07:57.204Z',
    });
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp, tftLog: () => current });
    started.push(world);
    await world.start(host);

    const said = momentsOf(host);
    expect(said).toHaveLength(1);
    expect(said[0].text).toContain('这个框只能你点');
    expect(said[0].meta.kind).toBe('milestone');
  });

  it('强化窗口推 choice，同一个窗口不重复；正文里没有强化名', async () => {
    vi.useFakeTimers();
    const client = tftOnly();
    let current = log();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp, tftLog: () => current });
    started.push(world);
    await world.start(host);

    current = log({ choiceAt: '2026-11-26T14:09:30.000Z', choiceCount: 3, choiceEvent: 'BeginGame' });
    await vi.advanceTimersByTimeAsync(3000);
    const choices = momentsOf(host).filter((moment) => moment.meta.kind === 'choice');
    expect(choices).toHaveLength(1);
    expect(choices[0].text).toBe('该选强化了。');

    await vi.advanceTimersByTimeAsync(4000);
    expect(momentsOf(host).filter((moment) => moment.meta.kind === 'choice')).toHaveLength(1);
  });

  it('安静档：进局那句被档位挡掉，强化窗口照说但不提问', async () => {
    vi.useFakeTimers();
    const client = tftOnly();
    let current = log();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { voiceTft: 'quiet' }, undefined, { presence: tftUp, tftLog: () => current });
    started.push(world);
    await world.start(host);
    expect(momentsOf(host)).toHaveLength(0);

    current = log({ choiceAt: '2026-11-26T14:09:30.000Z', choiceCount: 3 });
    await vi.advanceTimersByTimeAsync(3000);
    const said = momentsOf(host);
    expect(said).toHaveLength(1);
    expect(said[0].meta.ask).toBe('');
  });

  it('离开局内推一页：名次、时长、赛前对照；coach_result 是同一份', async () => {
    vi.useFakeTimers();
    const client = tftOnly();
    let current = log();
    const summary: TftEogSummary = {
      gameId: 9011,
      queueId: 1100,
      durationSec: 1884,
      placement: 3,
      augments: ['Boxing Lessons'],
      pieces: ['DA_18_A', 'DA_18_B', 'DA_18_C', 'DA_18_D'].map((apiName) => ({ apiName, name: null })),
      note: '局末统计读到了',
    };
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, {
      presence: tftUp,
      tftLog: () => current,
      tftEog: () => ({ summary, mtimeMs: Date.now(), reason: '局末统计读到了' }),
      metatft: fakeMetatftFourUnits(),
    });
    started.push(world);
    await world.start(host);
    // 赛前先看一眼榜：局末的「对照」只用已经取到过的那一份，不在结算时再拉。
    await toolText(world, 'coach_tft_comps');

    current = log({ lobbyState: 'frontend', phase: '' });
    await vi.advanceTimersByTimeAsync(3000);

    const pages = eventsOf(host, RESULT_EVENT);
    expect(pages).toHaveLength(1);
    const text = String(pages[0].text);
    expect(text).toContain('第 3 名');
    expect(text).toContain('31:24');
    expect(text).toContain('对照：');
    expect(text).toContain('弈子重合 4 个');
    expect(String(await toolText(world, 'coach_result'))).toContain('第 3 名');
  });

  it('局末统计没读到时也给一页，说清缺的是统计而不是这一局', async () => {
    vi.useFakeTimers();
    const client = tftOnly();
    let current = log();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, {
      presence: tftUp,
      tftLog: () => current,
      tftEog: () => ({ summary: null, mtimeMs: 0, reason: '没有局末统计（这一局可能没写完）' }),
    });
    started.push(world);
    await world.start(host);

    current = log({ lobbyState: 'frontend', phase: '' });
    await vi.advanceTimersByTimeAsync(3000);

    const pages = eventsOf(host, RESULT_EVENT);
    expect(pages).toHaveLength(1);
    expect(String(pages[0].text)).toContain('没读到局末统计');
    expect(String(await toolText(world, 'coach_result'))).toContain('没读到局末统计');
  });

  it('跨模式不串台：峡谷打完后再打完云顶，coach_result 给云顶那一页', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 9102, queue: { id: 420 } } };
    client.eogStats = {
      gameLength: 1_234_000,
      participants: [
        { summonerName: '打野#1122', teamId: 100 },
        { summonerName: '另一位#3344', teamId: 200 },
      ],
      teams: [
        { teamId: 100, win: 'Fail' },
        { teamId: 200, win: 'Win' },
      ],
    };
    let tftRunning = false;
    let facts: TftLogFacts | null = null;
    const world = makeWorld(client, LOCKFILE, {}, undefined, {
      presence: async () => ({ client: true, lol: true, tft: tftRunning, game: false }),
      tftLog: () => facts,
      tftEog: () => ({
        summary: {
          gameId: 9012,
          queueId: 1100,
          durationSec: 1884,
          placement: 2,
          augments: [],
          pieces: [],
          note: '局末统计读到了',
        },
        mtimeMs: Date.now(),
        reason: '局末统计读到了',
      }),
    });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(1000);

    // 一局峡谷打完：这一页先冻住，`coach_result` 答它。
    client.session = { phase: 'EndOfGame', gameData: { queue: { id: 420 } } };
    await vi.advanceTimersByTimeAsync(3000);
    expect(await toolText(world, 'coach_result')).toContain('结果：');

    // 同一台机器接着开云顶独立版：云顶不写 gameflow，这一页必须顶掉上一局峡谷那页。
    // 进程状态有 20 秒缓存，推过这个窗口才会看到 TFT 进程上线。
    tftRunning = true;
    facts = log();
    await vi.advanceTimersByTimeAsync(21_000);
    facts = log({ lobbyState: 'frontend', phase: '' });
    await vi.advanceTimersByTimeAsync(3000);

    const page = await toolText(world, 'coach_result');
    expect(page).toContain('第 2 名');
    expect(page).not.toContain('结算面板');
    expect(await toolText(world, 'coach_health')).toContain('赛后一页：已生成（云顶局末统计）');
  });

  it('coach_live 在独立版里也走云顶口径：不读 2999，并说明看不到棋盘', async () => {
    const client = tftOnly();
    const current = log();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp, tftLog: () => current });
    started.push(world);
    await world.start(makeHost());

    const live = await toolText(world, 'coach_live');
    expect(live).toContain('coach_tft_comps');
    expect(live).toContain('看不到你的棋盘');
    expect(live).not.toContain('2999');
    expect(client.count('/lol-end-of-game/v1/state')).toBe(0);
  });

  it('独立版下 coach_tft_comps 用日志里的队列，不再说「不是云顶队列」', async () => {    const client = tftOnly();
    const current = log();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { presence: tftUp, tftLog: () => current });
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_tft_comps');
    expect(text).not.toContain('现在不是云顶队列');
    expect(text).toContain('队列来源：TFT 日志');
  });

  it('health 里能看到云顶这一局说了几条、局末读没读到', async () => {
    vi.useFakeTimers();
    const client = tftOnly();
    let current = log();
    const world = makeWorld(client, LOCKFILE, {}, undefined, {
      presence: tftUp,
      tftLog: () => current,
      tftEog: () => ({ summary: null, mtimeMs: 0, reason: '没有局末统计' }),
    });
    started.push(world);
    await world.start(makeHost());
    expect(await toolText(world, 'coach_health')).toContain('云顶播报：');

    current = log({ lobbyState: 'frontend', phase: '' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await toolText(world, 'coach_health')).toContain('云顶局末：');
  });
});

/** 四弈子的阵容榜替身：局末的棋子和它对得上，`对照` 才有话可说。 */
function fakeMetatftFourUnits() {
  return new MetatftSource({
    fetchJson: async (url: string) => {
      if (url.includes('comps_stats')) {
        return { results: [{ cluster: '', places: [999_999] }, { cluster: '426001', places: [1000, 1200, 1300, 1200, 1100, 900, 800, 500] }] };
      }
      if (url.endsWith('comps_data')) {
        return {
          results: {
            data: {
              tft_set: 'TFTSet18',
              cluster_details: {
                '426001': { units_string: 'DA_18_A, DA_18_B, DA_18_C, DA_18_D', traits_string: 'DA_18_Defender_3' },
              },
            },
            games: {},
          },
          updated: 1_795_685_605_658,
          tft_set: 'TFTSet18',
          queue_id: 1100,
        };
      }
      return { results: { '426001': { augments: [] } } };
    },
  });
}

// ── 锻造器（AR10）与话痨档位（SH6） ───────────────────────────────────

/** 三张锻造器：名字在资料表里全查得到，说明写着「获得 N 个【属性锻造器】」。 */
function fakeAugmentsWithAnvil() {
  return new AugmentSource({
    fetchJson: async (url: string) =>
      url.includes('gtimg')
        ? [
            { augmentID: 1404, name_en: 'ARAM_Stats', name_cn: '属性！', level: 'kSilver', tooltip: '获得2个【属性锻造器】！' },
            { augmentID: 1403, name_en: 'ARAM_StatsOnStats', name_cn: '属性叠属性！', level: 'kGold', tooltip: '获得3个【属性锻造器】！' },
            {
              augmentID: 1402,
              name_en: 'ARAM_StatsOnStatsOnStats',
              name_cn: '属性叠属性叠属性！',
              level: 'kPrismatic',
              tooltip: '获得4个【属性锻造器】！',
            },
          ]
        : { data: { _fieldValues: { enc: JSON.stringify({ dtstatdate: '20261124', augmentlist: '' }) } } },
  });
}

describe('锻造器不推荐（AR10）', () => {
  it('三张全是锻造器：明细照推、一句话不说', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(
      path,
      logLine(nowStamp(), candidates('ARAM_Stats', 'ARAM_StatsOnStats', 'ARAM_StatsOnStatsOnStats')),
      'utf8',
    );

    const client = new FakeClient();
    client.session = mayhemSession();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugmentsWithAnvil());
    started.push(world);
    await world.start(host);

    // 事实照旧可查：这一轮是哪三张、为什么没有建议。
    const details = augmentEvents(host);
    expect(details).toHaveLength(1);
    expect(String(details[0].text)).toContain('三张都是锻造器类：不排序、不播报');
    // 但没有一句「该选哪张」：后期每次买锻造器都来一句，是最吵的沉默。
    // 进局那句 milestone 不受影响——它不是这一轮候选的建议。
    const choices = eventsOf(host, MOMENT_EVENT).filter((event) => (event.meta as { kind?: string })?.kind === 'choice');
    expect(choices).toHaveLength(0);
  });
});

describe('话痨档位（SH6）', () => {
  it('档位为 off 时进局不播报，阶段事件照旧', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { voiceLevel: 'off' });
    started.push(world);
    await world.start(host);

    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', queue: { id: 420 }, gameId: 9101 } };
    await vi.advanceTimersByTimeAsync(1000);

    expect(eventsOf(host, MOMENT_EVENT)).toHaveLength(0);
    expect(eventsOf(host, PHASE_EVENT).length).toBeGreaterThan(0);
  });

  it('认不出的档位按 normal 走，不会把这一局说哑', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const host = makeHost();
    // 磁盘上的配置是手改的 JSON：拼错一个字母不该等于关掉播报。
    const world = makeWorld(client, LOCKFILE, { voiceLevel: 'norml' as never });
    started.push(world);
    await world.start(host);

    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', queue: { id: 420 }, gameId: 9102 } };
    await vi.advanceTimersByTimeAsync(1000);

    expect(eventsOf(host, MOMENT_EVENT)).toHaveLength(1);
  });

  it('off 连赛前那两句也不说：关掉的是整个说话层，不只是局内', async () => {
    const client = new FakeClient();
    client.session = ARAM_SESSION;
    client.champSelect = ARAM_SELECT;
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { voiceLevel: 'off' });
    started.push(world);
    await world.start(host);

    // 赛前的闸门建在「进局」之前，曾经不带档位——那样 off 只是把局内说哑，赛前照样开口。
    expect(eventsOf(host, MOMENT_EVENT)).toHaveLength(0);
    // 明细与 `coach.advice` 照旧：静音的是「主动开口」，不是「你来查」。
    expect(eventsOf(host, ADVICE_EVENT).length).toBeGreaterThan(0);
  });
});

// ── 三选一推送节流 ──────────────────────────────────────────────────

describe('三选一推送节流', () => {
  it('collapses the same three the client re-offers right after a pick', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), pick(0)), 'utf8'); // 上一轮的收尾，开局不推

    const client = new FakeClient();
    client.session = mayhemSession();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(host);
    expect(augmentEvents(host)).toHaveLength(0);

    // 实测形态：出三张 → 选了 → 客户端又把同样三张推回来（一局里连推四次）。
    const three = candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding');
    appendFileSync(path, logLine(nowStamp(), three), 'utf8');
    appendFileSync(path, logLine(nowStamp(), pick(0)), 'utf8');
    appendFileSync(path, logLine(nowStamp(), three), 'utf8');
    await vi.advanceTimersByTimeAsync(400);

    expect(augmentEvents(host)).toHaveLength(1);
  });

  it('still pushes a different set inside the same window', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'coach-log-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, logLine(nowStamp(), pick(0)), 'utf8');

    const client = new FakeClient();
    client.session = mayhemSession();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(host);

    appendFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan', 'VeilOfWarding')), 'utf8');
    await vi.advanceTimersByTimeAsync(400);
    appendFileSync(path, logLine(nowStamp(), candidates('ARAM_BluntForce', 'EscapePlan')), 'utf8');
    await vi.advanceTimersByTimeAsync(400);

    const events = augmentEvents(host);
    expect(events).toHaveLength(2);
    expect(events[1].meta).toMatchObject({ candidates: ['ARAM_BluntForce', 'EscapePlan'] });
  });
});

// ── 乱斗：赛前一句、局内四类、通道坏了要写出来（AR2 / AR5 / AR9） ─────────────

function aramInGameSession() {
  return { phase: 'InProgress', gameData: { gameMode: 'ARAM', gameId: 6001, queue: { id: 450, name: '极地大乱斗' } } };
}

/** 只答 `eventdata`、`playerlist` 与 `allgamedata` 的局内接口；事件列表可以随测试变。 */
function aramLcd(events: () => unknown[]) {
  return new LcdClient({
    get: async (path: string) => {
      if (path.endsWith('eventdata')) return { Events: events() };
      if (path.endsWith('playerlist')) {
        return [
          { summonerName: 'me', championName: '劫', team: 'ORDER', isDead: false },
          { summonerName: 'mate', championName: '亚索', team: 'ORDER', isDead: false },
        ];
      }
      if (path.endsWith('activeplayername')) return 'me';
      if (path.endsWith('allgamedata')) return { gameData: { gameTime: 300, mapName: 'Map12' } };
      throw new Error(`${path} answered 404`);
    },
  });
}

describe('乱斗线', () => {
  it('bench 到了说一句人话，而不是只推一份明细（AR2）', async () => {
    const client = new FakeClient();
    client.session = ARAM_SESSION;
    client.champSelect = ARAM_SELECT;
    const host = makeHost();
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    const texts = eventsOf(host, MOMENT_EVENT).map((event) => String(event.text));
    expect(texts).toContain('可用里 亚索 比你现在的 劫 名次高 9 位。');
  });

  it('局内三杀说一次，读多少拍都不重复（AR5）', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = aramInGameSession();
    // 连杀从 `ChampionKill` 自己数：`Multikill` 实测不带击杀者（V8），归因不了就不该用它说话。
    const events = [
      { EventID: 11, EventName: 'ChampionKill', EventTime: 240, KillerName: 'me', VictimName: 'foe1' },
      { EventID: 12, EventName: 'ChampionKill', EventTime: 246, KillerName: 'me', VictimName: 'foe2' },
      { EventID: 13, EventName: 'ChampionKill', EventTime: 252, KillerName: 'me', VictimName: 'foe3' },
    ];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: aramLcd(() => events) });
    started.push(world);
    await world.start(host);

    const texts = () => eventsOf(host, MOMENT_EVENT).map((event) => String(event.text));
    expect(texts()).toContain('三杀，漂亮（04:12）。');

    await vi.advanceTimersByTimeAsync(4000);
    expect(texts().filter((text) => text.includes('三杀'))).toHaveLength(1);
  });

  it('eventdata 一直不应答时写进 coach_health，而不是沉默得像不想说话（AR9）', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = aramInGameSession();
    const host = makeHost();
    // 默认的局内接口不可用：这正是 V8 不过时的形态。
    const world = makeWorld(client);
    started.push(world);
    await world.start(host);

    await vi.advanceTimersByTimeAsync(3000);
    const health = await toolText(world, 'coach_health');
    expect(health).toContain('局内播报：');
    expect(health).toContain('退避 30 秒');
  });
});

// ── 峡谷线（SR3 / SR4） ────────────────────────────────────────────────

function riftInGameSession() {
  return { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', gameId: 6101, queue: { id: 420, name: 'Ranked Solo/Duo' } } };
}

/** 只答 `eventdata`、`playerlist` 与 `activeplayername` 的局内接口。 */
function riftLcd(events: () => unknown[]) {
  return new LcdClient({
    get: async (path: string) => {
      if (path.endsWith('eventdata')) return { Events: events() };
      if (path.endsWith('playerlist')) {
        return [
          { summonerName: 'me', championName: '劫', team: 'ORDER', isDead: false },
          { summonerName: 'mate', championName: '亚索', team: 'ORDER', isDead: false },
        ];
      }
      if (path.endsWith('activeplayername')) return 'me';
      throw new Error(`${path} answered 404`);
    },
  });
}

describe('峡谷线', () => {
  it('局内一血说一句，归因到自己（SR3）', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 2, EventName: 'ChampionKill', EventTime: 161, KillerName: 'me', VictimName: 'foe1' },
    ];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: riftLcd(() => events) });
    started.push(world);
    await world.start(host);

    const texts = eventsOf(host, MOMENT_EVENT).map((event) => String(event.text));
    expect(texts).toContain('一血，你拿的（02:41）。');
    // 载入窗口不开口：进局那句要等 InProgress，`GameStart` 时一句话都没有。
    expect(texts.filter((text) => text.includes('一血'))).toHaveLength(1);
  });

  it('大龙出生不再按时钟报时：没被拿就没有大龙那句话（SR4 撤回）', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 9, EventName: 'TurretKilled', EventTime: 1200, TurretKilled: 'Turret_T1_C_02_A' },
    ];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: riftLcd(() => events) });
    started.push(world);
    await world.start(host);

    const texts = () => eventsOf(host, MOMENT_EVENT).map((event) => String(event.text));
    expect(texts()).toContain('己方推掉二塔（20:00）。');
    expect(texts().some((text) => text.includes('大龙已出'))).toBe(false);
  });

  it('coach_health 用同一句话报告峡谷局内通道的状态', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, {
      lcd: riftLcd(() => [{ EventID: 1, EventName: 'GameStart', EventTime: 5 }]),
    });
    started.push(world);
    await world.start(host);

    const health = await toolText(world, 'coach_health');
    expect(health).toContain('局内播报：在听（峡谷，每拍读 eventdata）');
  });
});

// ── 野区计时已撤回（原 SR5，2026-11-30 移除）─────────────────────────────

describe('野区计时不再存在', () => {
  it('coach_live 不带任何刷新时间，coach_health 也不再报计时状态', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 2, EventName: 'DragonKill', EventTime: 300, DragonType: 'Fire', KillerName: 'me' },
      { EventID: 3, EventName: 'BaronKill', EventTime: 1500, KillerName: 'me' },
    ];
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: riftLcd(() => events) });
    started.push(world);
    await world.start(makeHost());

    const text = await toolText(world, 'coach_live');
    expect(text).not.toContain('资源计时');
    expect(text).not.toContain('预计');
    expect(text).not.toContain('推算');
    // 已发生的事件仍然给：撤回的是「下一次几点刷」，不是战报。
    expect(text).toContain('小龙');

    const health = await toolText(world, 'coach_health');
    expect(health).not.toContain('野区计时');
    expect(health).not.toContain('规则表');
  });
});

/**
 * 话术人格化（`SH10` / `SH11`，设计文档 §13）。
 *
 * 这里验的是「接口真的接上了」：环境提示词的变量表与模板一致、口吻真的改得到正文、
 * 话术包坏了会被说出来。措辞本身在 `tests/voice-profile.test.ts` 里逐条验证。
 */
describe('话术人格化（SH10 / SH11）', () => {
  /** 设置页的两条路径都走 `webUi().invoke`；声明里它是可选的，测试里必须有。 */
  const invoke = async (world: CoachWorld, panel: string, method: string, args: unknown[] = []): Promise<Record<string, unknown>> => {
    const call = world.webUi().invoke;
    if (!call) throw new Error('这个 World 没有声明 invoke');
    return (await call(panel, method, args)) as Record<string, unknown>;
  };

  it('环境提示词的变量只有档位与口吻，没有每一拍都在变的实时状态', () => {
    const world = makeWorld(new FakeClient());
    started.push(world);
    const vars = world.envPromptVars();
    expect(vars.botName).toBe('Coo');
    expect(vars.voiceProfile).toContain('教练');
    expect(vars.riftLevel).toBeTruthy();
    expect(vars.aramLevel).toBeTruthy();
    expect(vars.tftLevel).toBeTruthy();
    expect(Object.keys(vars).sort()).toEqual(['aramLevel', 'botName', 'riftLevel', 'tftLevel', 'voiceProfile']);
  });

  it('声明了 envPrompt 模板，路径指向包内那份，变量表与运行时一一对应', () => {
    const world = makeWorld(new FakeClient());
    started.push(world);
    const env = (world.webUi().promptDocs ?? []).find((doc) => doc.role === 'envPrompt');
    expect(env).toBeTruthy();
    if (!env) return;
    expect(env.key).toBe('worlds.coach.envPrompt');
    expect(env.path.endsWith('ENV_PROMPT.md')).toBe(true);
    const template = readFileSync(env.path, 'utf8');
    expect(template).toContain('{{voiceProfile}}');
    expect((env.vars ?? []).map((item) => item.name).sort()).toEqual(Object.keys(world.envPromptVars()).sort());
  });

  it('默认口吻不加参考行：正文与改动前逐字相同', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 2, EventName: 'ChampionKill', EventTime: 161, KillerName: 'me', VictimName: 'foe1' },
    ];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: riftLcd(() => events) });
    started.push(world);
    await world.start(host);

    const line = eventsOf(host, MOMENT_EVENT)
      .map((event) => String(event.text))
      .find((text) => text.includes('一血'));
    expect(line).toBe('一血，你拿的（02:41）。');
  });

  it('换口吻：同一事实多出一行参考，事实行一字不变', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 2, EventName: 'ChampionKill', EventTime: 161, KillerName: 'me', VictimName: 'foe1' },
    ];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { voiceProfile: 'teammate' }, undefined, { lcd: riftLcd(() => events) });
    started.push(world);
    await world.start(host);

    const line = eventsOf(host, MOMENT_EVENT)
      .map((event) => String(event.text))
      .find((text) => text.includes('一血'));
    expect(line).toBe('一血，你拿的（02:41）。\n可参考这样说：一血，你拿的（02:41），这波咱们赚了。');
    // 档位也随事件走：这一条是 highlight，照说档（choice / milestone）才没有参考行。
    const meta = eventsOf(host, MOMENT_EVENT).find((event) => String(event.text).includes('一血'))?.meta as Record<string, unknown>;
    expect(meta.speech).toBe('fact');
  });

  it('自定义话术包：从部署目录读，读到就用', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'coach-voice-'));
    writeFileSync(join(dir, 'my-voice.json'), JSON.stringify({ rules: { 'rift.highlight.ours': '{fact}，这波我记下了。' } }), 'utf8');
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 2, EventName: 'ChampionKill', EventTime: 161, KillerName: 'me', VictimName: 'foe1' },
    ];
    const host = makeHost();
    const world = makeWorld(
      client,
      LOCKFILE,
      { voiceProfile: 'custom', voicePack: 'my-voice.json' },
      undefined,
      { lcd: riftLcd(() => events), botDir: dir },
    );
    started.push(world);
    await world.start(host);

    const line = eventsOf(host, MOMENT_EVENT)
      .map((event) => String(event.text))
      .find((text) => text.includes('一血'));
    expect(line).toBe('一血，你拿的（02:41）。\n可参考这样说：一血，你拿的（02:41），这波我记下了。');
  });

  it('话术包读不到：回退教练口吻，设置页写明原因，不静默', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = riftInGameSession();
    const events = [
      { EventID: 1, EventName: 'GameStart', EventTime: 5 },
      { EventID: 2, EventName: 'ChampionKill', EventTime: 161, KillerName: 'me', VictimName: 'foe1' },
    ];
    const host = makeHost();
    const world = makeWorld(client, LOCKFILE, { voiceProfile: 'custom' }, undefined, { lcd: riftLcd(() => events) });
    started.push(world);
    await world.start(host);

    const line = eventsOf(host, MOMENT_EVENT)
      .map((event) => String(event.text))
      .find((text) => text.includes('一血'));
    expect(line).toBe('一血，你拿的（02:41）。');

    const snapshot = await invoke(world, 'config', 'read');
    expect(String(snapshot.voiceProfile)).toBe('custom');
    expect(String(snapshot.voiceProfileNote)).toContain('读不到');
    expect(String(snapshot.voiceProfileNote)).toContain('回退');
  });

  it('设置页写口吻：合法值写进去，非法值与带路径的包名被点名丢掉', async () => {
    const world = makeWorld(new FakeClient());
    started.push(world);
    await world.start(makeHost());

    const saved = await invoke(world, 'config', 'save', [{ voiceProfile: 'tablemate', voicePack: 'mine.json' }]);
    expect(saved.dropped).toEqual([]);
    expect(configOf(world).voiceProfile).toBe('tablemate');
    expect(configOf(world).voicePack).toBe('mine.json');

    const bad = await invoke(world, 'config', 'save', [{ voiceProfile: 'teammate!', voicePack: '../escape.json' }]);
    expect((bad.dropped as string[]).sort()).toEqual(['voicePack', 'voiceProfile']);
    expect(configOf(world).voiceProfile).toBe('tablemate');

    // `.` / `..` 在保存侧也拒绝：不能保存成功、读回来却悄悄变成默认文件名。
    const dots = await invoke(world, 'config', 'save', [{ voicePack: '..' }]);
    expect(dots.dropped).toEqual(['voicePack']);
    expect(configOf(world).voicePack).toBe('mine.json');
  });
});

/**
 * 运行日志（`SH12`）：页面下方那块滚动区。
 *
 * 验三件事：真的有人在往里写、序号单调（页面靠它增量追加）、时刻是这台机器时区的 `HH:MM:SS`。
 * 具体措辞不逐字断言——那份日志是给人排查用的，不是给测试用的。
 */
describe('运行日志（SH12）', () => {
  const readLog = async (world: CoachWorld): Promise<{ rows: Array<{ seq: number; at: string; tone: string; text: string }>; seq: number }> => {
    const invoke = world.webUi().invoke;
    if (!invoke) throw new Error('这个 World 没有数据面');
    const status = (await invoke('status', 'status', [])) as Record<string, unknown>;
    return {
      rows: (status.log ?? []) as Array<{ seq: number; at: string; tone: string; text: string }>,
      seq: Number(status.logSeq ?? 0),
    };
  };

  it('启动与每一次播报都进日志，序号递增，时刻是 HH:MM:SS', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());

    const before = await readLog(world);
    expect(before.seq).toBeGreaterThan(0);
    expect(before.rows[0].text).toContain('World 启动');

    client.session = { phase: 'InProgress', gameData: { gameMode: 'CLASSIC', queue: { id: 420 }, gameId: 9011 } };
    await vi.advanceTimersByTimeAsync(1000);

    const after = await readLog(world);
    const fresh = after.rows.filter((row) => row.seq > before.seq);
    expect(fresh.some((row) => row.text.startsWith('播报 rift/milestone'))).toBe(true);
    // 序号严格递增：页面按它判断「哪些是新的」，重复或回退都会漏行。
    for (let i = 1; i < after.rows.length; i += 1) expect(after.rows[i].seq).toBeGreaterThan(after.rows[i - 1].seq);
    for (const row of after.rows) expect(row.at).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('云顶日志说 ChoiceCount=0 时，说明写的是「客户端没给候选」，不是「这一档不给」', async () => {
    const facts: TftLogFacts = {
      at: new Date().toISOString(),
      firstAt: null,
      lobbyState: 'ingame',
      phase: 'combat',
      queueId: 6080,
      queueName: '自然之力 恭喜发财 (BETA)',
      afkCheck: false,
      afkAt: null,
      choiceCount: 0,
      choiceAt: null,
      choiceEvent: '',
      ageMs: 1000,
    };
    const world = makeWorld(new FakeClient(), LOCKFILE, {}, undefined, {
      presence: async () => ({ client: true, lol: true, tft: true, game: false }),
      tftLog: () => facts,
    });
    started.push(world);
    await world.start(makeHost());

    const invoke = world.webUi().invoke;
    if (!invoke) throw new Error('这个 World 没有数据面');
    const status = (await invoke('status', 'status', [])) as Record<string, unknown>;
    const note = String((status.tft as Record<string, unknown>)?.voiceNote ?? '');
    expect(note).toContain('ChoiceCount=0');
    expect(note).toContain('客户端日志');
    expect(note).not.toContain('这一档');
  });
});

// ── SH13–SH16：流水、账本、内存态、知识包 ─────────────────────────────

/** 十人名单：ARAM 的团灭与「我方击杀」都要五人齐。 */
function tenPlayers(meName = 'me') {
  const ours = [
    { summonerName: meName, championName: '劫', team: 'ORDER', isDead: false, scores: { kills: 2 } },
    { summonerName: 'mate1', championName: '亚索', team: 'ORDER', isDead: false, scores: { kills: 1 } },
    { summonerName: 'mate2', championName: '墨菲特', team: 'ORDER', isDead: false, scores: { kills: 0 } },
    { summonerName: 'mate3', championName: '安妮', team: 'ORDER', isDead: false, scores: { kills: 0 } },
    { summonerName: 'mate4', championName: '纳亚菲利', team: 'ORDER', isDead: false, scores: { kills: 0 } },
  ];
  const theirs = ['x', 'y', 'z', 'w', 'v'].map((name) => ({
    summonerName: name,
    championName: '盖伦',
    team: 'CHAOS',
    isDead: false,
    scores: { kills: 0 },
  }));
  return [...ours, ...theirs];
}

describe('SH13–SH16：流水、账本、内存态、知识包', () => {
  it('coach_events 记下局内事件，并标出哪条真播报了', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'ARAM', gameId: 7001, queue: { id: 450, name: '极地大乱斗' } } };
    const lcd = new LcdClient({
      get: async (path: string) => {
        if (path.endsWith('eventdata')) {
          return {
            Events: [
              { EventID: 1, EventName: 'ChampionKill', EventTime: 120, KillerName: 'me', VictimName: 'x' },
              { EventID: 2, EventName: 'ChampionKill', EventTime: 125, KillerName: 'me', VictimName: 'y' },
              { EventID: 3, EventName: 'ChampionKill', EventTime: 130, KillerName: 'me', VictimName: 'z' },
            ],
          };
        }
        if (path.endsWith('playerlist')) return tenPlayers();
        if (path.endsWith('activeplayername')) return 'me';
        if (path.endsWith('allgamedata')) return { gameData: { gameTime: 130 } };
        throw new Error(`${path} answered 404`);
      },
    });
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd });
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(1000);

    const text = await toolText(world, 'coach_events');
    // 归因到人：不写「三杀」，写「你 击杀 对面的盖伦」——时间轴上没有主语等于没说。
    expect(text).toContain('你 击杀 对面的盖伦');
    expect(text).toContain('02:00 你 击杀 对面的盖伦');
    expect(text).toContain('（已播报）');

    // 按类型筛：进局那条在 phase 类里，不会混进击杀。
    expect(await toolText(world, 'coach_events', { kind: 'phase' })).toContain('进入对局');
  });

  it('还没进局时 coach_events 说没有流水，不编历史', async () => {
    const world = makeWorld(new FakeClient());
    started.push(world);
    await world.start(makeHost());
    expect(await toolText(world, 'coach_events')).toContain('这一局还没有流水');
  });

  it('流水满 200 条后，同名阶段第二次出现仍然记得住（去重键不用 size）', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.session = { phase: 'Lobby' };
    const world = makeWorld(client);
    started.push(world);
    await world.start(makeHost());
    await vi.advanceTimersByTimeAsync(1000); // 第一拍只记基线，`lastPhase` 从大厅起算。

    // 把流水填到上限：旧实现拿 `history.size` 当去重键，满了之后恒等于 200，同名阶段会撞键。
    const history = (world as unknown as { history: { add(entry: Record<string, unknown>): unknown } }).history;
    for (let i = 0; i < 200; i += 1) {
      history.add({ key: `filler:${i}`, kind: 'event', at: '00:00', label: '填充', importance: 1, eventType: 'filler' });
    }

    client.session = { phase: 'None' };
    await vi.advanceTimersByTimeAsync(1000);
    client.session = { phase: 'Lobby' };
    await vi.advanceTimersByTimeAsync(1000);
    // 第二次往返：旧实现两次「大厅」的键都是 `phase:Lobby:200`，第二条会被 `seen` 吞掉。
    client.session = { phase: 'None' };
    await vi.advanceTimersByTimeAsync(1000);
    client.session = { phase: 'Lobby' };
    await vi.advanceTimersByTimeAsync(1000);

    const phases = await toolText(world, 'coach_events', { kind: 'phase' });
    expect(phases.match(/阶段变为「大厅」/g)).toHaveLength(2);
    expect(phases.match(/阶段变为「空闲」/g)).toHaveLength(2);
  });

  it('coach_transient 按对局钟算「多久没变」，第二拍才给秒数', async () => {
    const client = new FakeClient();
    client.session = { phase: 'InProgress', gameData: { gameMode: 'ARAM', gameId: 7002, queue: { id: 450, name: '极地大乱斗' } } };
    let gameTime = 300;
    const lcd = new LcdClient({
      get: async (path: string) => {
        if (path.endsWith('allgamedata')) return { gameData: { gameTime } };
        if (path.endsWith('activeplayer')) return { summonerName: 'me', currentGold: 900, level: 9 };
        if (path.endsWith('playerlist')) return tenPlayers();
        if (path.endsWith('activeplayername')) return 'me';
        if (path.endsWith('eventdata')) return { Events: [{ EventID: 1, EventName: 'DragonKill', EventTime: 200, DragonType: 'Fire' }] };
        throw new Error(`${path} answered 404`);
      },
    });
    const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd });
    started.push(world);
    await world.start(makeHost());

    const first = await toolText(world, 'coach_transient');
    expect(first).toContain('本局内存态（对局 05:00');
    expect(first).toContain('这一拍只记了基线');
    expect(first).toContain('我方击杀 3');

    gameTime = 360;
    const second = await toolText(world, 'coach_transient');
    expect(second).toContain('金币 900：05:00 之后没变（已 60 秒）');
    expect(second).toContain('上一条是 小龙（火）（03:20），之后过了 2 分 40 秒');
    // 合规口径必须写在回执里：只说数据新旧。
    expect(second).toContain('不推断人在做什么');
  });

  it('coach_ledger_read 在没有账本时说「还没有」，不是报错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-ledger-'));
    const world = makeWorld(new FakeClient(), LOCKFILE, {}, undefined, { ledgerFile: join(dir, 'ledger.jsonl') });
    started.push(world);
    await world.start(makeHost());
    const text = await toolText(world, 'coach_ledger_read');
    expect(text).toContain('账本里还没有对局摘要');
  });

  it('一局打完自动入账，重启后同一局不会再记一条', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'coach-ledger-'));
    const ledgerFile = join(dir, 'ledger.jsonl');
    const events = () => [{ EventID: 99, EventName: 'GameEnd', EventTime: 1574, Result: 'Win' }];

    const run = async () => {
      const client = new FakeClient();
      client.session = { phase: 'InProgress', gameData: { gameMode: 'ARAM', gameId: 9200, queue: { id: 450, name: '极地大乱斗' } } };
      const world = makeWorld(client, LOCKFILE, {}, undefined, { lcd: aramLcd(events), ledgerFile });
      started.push(world);
      await world.start(makeHost());
      await vi.advanceTimersByTimeAsync(1000);
      client.session = { phase: 'EndOfGame', gameData: { queue: { id: 450 } } };
      await vi.advanceTimersByTimeAsync(3000);
      return world;
    };

    const first = await run();
    const text = await toolText(first, 'coach_ledger_read');
    expect(text).toContain('对局摘要 1 条');
    expect(text).toContain('1 胜');
    const lines = readFileSync(ledgerFile, 'utf8').trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ gameId: 9200, queueKind: 'aram', outcome: 'win' });

    const second = await run();
    expect(readFileSync(ledgerFile, 'utf8').trim().split(/\r?\n/)).toHaveLength(1);
    expect(await toolText(second, 'coach_ledger_read')).toContain('对局摘要 1 条');
  });

  it('coach_knowledge 没放包就说没部署，放了就查得到', async () => {
    const empty = makeWorld(new FakeClient(), LOCKFILE, {}, undefined, { botDir: join(tmpdir(), 'coach-no-such-botdir') });
    started.push(empty);
    await empty.start(makeHost());
    const missing = await toolText(empty, 'coach_knowledge', { query: '劫' });
    expect(missing).toContain('知识包没部署');
    expect(missing).toContain('不联网');

    const dir = mkdtempSync(join(tmpdir(), 'coach-knowledge-'));
    writeFileSync(
      join(dir, 'coach-knowledge.json'),
      JSON.stringify({
        version: 1,
        patch: '26.23',
        updatedAt: '2026-11-30',
        champions: [{ name: '劫', alias: 'Zed', counters: ['被稳定控制链锁住时输出窗口会断'] }],
        augments: [],
      }),
      'utf8',
    );
    const world = makeWorld(new FakeClient(), LOCKFILE, {}, undefined, { botDir: dir });
    started.push(world);
    await world.start(makeHost());
    const hit = await toolText(world, 'coach_knowledge', { query: 'zed' });
    expect(hit).toContain('版本 26.23');
    expect(hit).toContain('【英雄】劫（Zed）');
    expect(hit).toContain('克制：被稳定控制链锁住时输出窗口会断');
    expect(await toolText(world, 'coach_knowledge', { query: '不存在的英雄' })).toContain('查不到就说查不到');
  });
});

// ── 轮询两档 + 退避（SR9）────────────────────────────────────────────

describe('轮询两档与退避', () => {
  const SESSION = '/lol-gameflow/v1/session';

  it('大厅里按待机档排拍，进局后回到对局档', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client, LOCKFILE, { pollSeconds: 1, idlePollSeconds: 5 });
    started.push(world);
    await world.start(makeHost());

    // 大厅：5 秒一拍。4 秒里不该有第二拍。
    const before = client.count(SESSION);
    await vi.advanceTimersByTimeAsync(4000);
    expect(client.count(SESSION)).toBe(before);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.count(SESSION)).toBe(before + 1);

    // 进局之后换成对局档：这一拍读到 InProgress，下一拍就只等 1 秒。
    client.session = { phase: 'InProgress', gameData: { gameMode: 'ARAM', queue: { id: 450 } } };
    await vi.advanceTimersByTimeAsync(5000);
    const mid = client.count(SESSION);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.count(SESSION)).toBe(mid + 1);
  });

  it('客户端在跑却读不到：连错一次就退避，间隔翻倍而不是继续每秒撞墙', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client, LOCKFILE, { pollSeconds: 1, idlePollSeconds: 1 });
    started.push(world);
    await world.start(makeHost());

    client.failSession = true;
    await vi.advanceTimersByTimeAsync(1000); // 第 1 次失败 → 间隔 2 秒
    expect(await toolText(world, 'coach_health')).toContain('连续 1 次读不到');
    const afterFirst = client.count(SESSION);

    await vi.advanceTimersByTimeAsync(1000); // 还差 1 秒，不该有拍
    expect(client.count(SESSION)).toBe(afterFirst);
    await vi.advanceTimersByTimeAsync(1000); // 第 2 次失败 → 间隔 4 秒
    expect(client.count(SESSION)).toBe(afterFirst + 1);
    expect(await toolText(world, 'coach_health')).toContain('连续 2 次读不到');

    // 读通之后立刻回到基础间隔，不用等退避自己走完。
    client.failSession = false;
    await vi.advanceTimersByTimeAsync(4000);
    const recovered = client.count(SESSION);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.count(SESSION)).toBe(recovered + 1);
    expect(await toolText(world, 'coach_health')).toContain('待机，每 1 秒问一次');
  });

  it('客户端没开不算失败：不会退避，只按待机档慢慢找', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    const world = makeWorld(client, null, { pollSeconds: 1, idlePollSeconds: 4 });
    started.push(world);
    await world.start(makeHost());

    await vi.advanceTimersByTimeAsync(20_000);
    const health = await toolText(world, 'coach_health');
    expect(health).toContain('轮询：客户端没开，每 4 秒问一次');
    expect(health).not.toContain('退避');
  });

  it('health 里写明现在这一档与理由', async () => {
    const client = new FakeClient();
    client.session = { phase: 'ChampSelect', gameData: { gameMode: 'CLASSIC', queue: { id: 420 } } };
    const world = makeWorld(client, LOCKFILE, { pollSeconds: 2, idlePollSeconds: 9 });
    started.push(world);
    await world.start(makeHost());
    expect(await toolText(world, 'coach_health')).toContain('轮询：对局中，每 2 秒问一次');
  });

  it('设置页能改这两个键，越界落到夹子上，类型不对要点名', async () => {
    const world = makeWorld(new FakeClient(), LOCKFILE, { pollSeconds: 1 });
    started.push(world);
    await world.start(makeHost());

    const state = await panelCall<{ idlePollSeconds: number; backoffMaxSeconds: number; pollLine: string }>(
      world,
      'config',
      'save',
      [{ idlePollSeconds: 9999, backoffMaxSeconds: 1 }],
    );
    expect(state.idlePollSeconds).toBe(300);
    expect(state.backoffMaxSeconds).toBe(30);
    // 页面只印服务端算好的那一句，不自己推「阶段 → 档位」。
    expect(state.pollLine).toContain('待机');

    const bad = await panelCall<{ dropped: string[] }>(world, 'config', 'save', [
      { idlePollSeconds: 'soon', backoffMaxSeconds: 'later' },
    ]);
    expect(bad.dropped).toEqual(['idlePollSeconds', 'backoffMaxSeconds']);
    expect(configOf(world).idlePollSeconds).toBe(300);
  });
});
