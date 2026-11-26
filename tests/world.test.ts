/**
 * The poll loop, exercised against a fake client.
 *
 * What is under test here is the behaviour that a live client makes hard to check: how many requests a
 * tick costs, when the queue list is re-read, when an event is pushed, and what the tools say when the
 * client stops answering. The transport and the lockfile lookup are injected for that reason.
 */
import { createCipheriv } from 'node:crypto';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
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
import { MetatftSource } from '../src/sources/metatft.ts';
import { TftStaticSource } from '../src/sources/tft-static.ts';
import { AugmentSource } from '../src/sources/augments.ts';
import type { TftLogFacts } from '../src/tftlog.ts';
import { CoachWorld, ADVICE_EVENT, AUGMENT_EVENT, GAMEOVER_EVENT, MOMENT_EVENT, PHASE_EVENT, READY_CHECK_ACCEPT_PATH, READY_CHECK_STATE_PATH } from '../src/world.ts';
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
    lcd?: LcdClient;
    post?(credentials: ClientCredentials, path: string): Promise<unknown>;
    metatft?: MetatftSource;
    tftStatic?: TftStaticSource;
    /** 进程检查；默认「LoL 客户端在、TFT 不在」，云顶相关的用例要换成 tft: true。 */
    presence?: () => Promise<RunningProcesses>;
    /** TFT 日志；默认没有，免得单测去读本机真在写的那份。 */
    tftLog?: () => TftLogFacts | null;
  } = {},
) {
  const section = {
    ...coachDefaults(),
    enabled: true,
    pollSeconds: 1,
    // 默认指向一个不存在的日志，免得单测去读本机真实的那份。
    mayhemLog: join(tmpdir(), 'coach-no-such-icreate.log'),
    ...cfg,
  } as CoachConfigSection;
  const ctx = {
    id: 'coach',
    cfg: section,
    timezone: 'Asia/Shanghai',
    // 设置页写回配置就走这里；框架的实现是深合并进 worlds.coach 同时落盘，这里只需活对象同步。
    persist: (patch: Partial<CoachConfigSection>) => Object.assign(section, patch),
  } as unknown as WorldContext<CoachConfigSection>;
  const world = new CoachWorld(ctx, {
    get: (target, path) => client.get(target, path),
    credentials: async () => ({ credentials, tried: ['lockfile 可用（测试）'] }),
    presence: extra.presence ?? (async () => ({ client: true, lol: true, tft: false, game: false })),
    tftLog: extra.tftLog ?? (() => null),
    aramhex: extra.aramhex ?? fakeAramhex(),
    // 局内接口默认不可用：没有对局的机器上本来就不会有人听 2999。
    lcd: extra.lcd ?? new LcdClient({ get: async () => { throw new Error('2999 没人应答'); } }),
    ...(augments ? { augments } : {}),
    ...(extra.post ? { post: extra.post } : {}),
    ...(extra.metatft ? { metatft: extra.metatft } : { metatft: fakeMetatft() }),
    ...(extra.tftStatic ? { tftStatic: extra.tftStatic } : { tftStatic: fakeTftStatic() }),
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

async function toolText(world: CoachWorld, name: string): Promise<string> {
  const tool = world.tools().find((decl) => decl.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler({}, {} as never);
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
    expect(live).toContain('刚才值得说的：');
    expect(live).toContain('进了（单双排）');
  });

  it('re-reads the queue list when a different client answers', async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    let current: ClientCredentials | null = LOCKFILE;
    const ctx = {
      id: 'coach',
      cfg: { ...coachDefaults(), enabled: true, pollSeconds: 1 } as CoachConfigSection,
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
    await vi.advanceTimersByTimeAsync(1000);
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
      cfg: { ...coachDefaults(), enabled: true, pollSeconds: 1 } as CoachConfigSection,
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
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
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
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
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

  it('lists the draft and says the source is missing for ranked', async () => {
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
    expect(text).toContain('没有可信的公开胜率源');
    expect(text).not.toContain('排第');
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

  it('gives the rift structure and keeps every win rate out of it', async () => {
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
    expect(text).toContain('阵容结构（按客户端职业标签统计');
    expect(text).toContain('前排：已选里没有坦克或战士标签');
    expect(text).toContain('还没定人的位置：上单');
    expect(text).not.toContain('%'); // 峡谷这一档没有任何胜率数字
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
    const world = makeWorld(client, LOCKFILE, { mayhemLog: path }, fakeAugments());
    started.push(world);
    await world.start(makeHost());

    expect(await toolText(world, 'coach_augments')).toContain('胜率');
    expect(await toolText(world, 'coach_health')).toContain('仅本地自用');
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
    expect(state.hideAugmentWinRates).toBe(false);
    expect(state.mayhem).toBe(true);
    expect(state.onlineTables).toBe(true);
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

  it('drops fields the panel is not allowed to write', async () => {
    const world = makeWorld(new FakeClient(), LOCKFILE, { pollSeconds: 2, autoAcceptDelaySeconds: 1 });
    const state = await panelCall<Record<string, unknown>>(world, 'config', 'save', [
      { pollSeconds: 9, lockfile: 'C://somewhere', autoAcceptDelaySeconds: 'abc' },
    ]);
    // 三样都不是面板的字段或类型不对，一律不写。
    expect(configOf(world).pollSeconds).toBe(2);
    expect(configOf(world).lockfile).toBe('');
    expect(state.autoAcceptDelaySeconds).toBe(1);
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
      choiceCount: 0,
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
