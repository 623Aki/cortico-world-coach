/**
 * 局内数据（Live Client Data）：`https://127.0.0.1:2999/liveclientdata/*`。
 *
 * 官方本地接口、自签证书、只读、不需要 Riot API key。四个端点各管一件事：
 *   allgamedata  → 对局时长 / 地图 / 模式（顺带整份快照，这里只取自己用得到的）
 *   activeplayer → 自己的金币、等级、属性、技能点
 *   playerlist   → 十个人的英雄、位置、装备、KDA、补刀、视野分
 *   eventdata    → 小龙 / 大龙 / 先锋 / 推塔 / 击杀
 *
 * 两条硬边界：
 *   1. 敌方金币 LCD 不暴露。这里只按「可见装备的价格合计」给一个明确标注的估算值，不冒充真实金币。
 *   2. 只给事实与可选项，不给「现在必须去下路」这类指令（Riot 对实时动态信息与代做决策有明确限制）。
 *
 * 读不到就是一句「客户端没给」，不抛穿到 World：不在对局时 2999 端口根本不会应答，这是正常形态。
 */
import { request } from 'node:https';
import { clock } from './format.ts';
import { localTeamOf, parseRoster, type RosterEntry } from './live-roster.ts';
import { positionLabel } from './modes.ts';

/** 官方固定端口。客户端一进对局就监听，退出即关。 */
export const LCD_PORT = 2999;

export const LCD_PATHS = {
  allGameData: '/liveclientdata/allgamedata',
  activePlayer: '/liveclientdata/activeplayer',
  playerList: '/liveclientdata/playerlist',
  eventData: '/liveclientdata/eventdata',
  /** 只返回一个 JSON 字符串：自己的召唤师名。判「哪个是我」用它，比读整份 activeplayer 便宜。 */
  activePlayerName: '/liveclientdata/activeplayername',
} as const;

/** 自己这一局的资源与战力。字段取不到就是 null，不写 0。 */
export interface ActiveFacts {
  gold: number | null;
  level: number | null;
  championName: string;
  stats: {
    attackDamage: number | null;
    abilityPower: number | null;
    armor: number | null;
    magicResist: number | null;
    moveSpeed: number | null;
    maxHealth: number | null;
    critChance: number | null;
  };
  /** 已点技能，按 Q/W/E/R 顺序；没给的位不列。 */
  abilities: Array<{ slot: string; level: number | null; name: string }>;
}

/** 场上的一位玩家。召唤师名不进这里：输出用不到，少带一个标识少一分风险。 */
export interface LivePlayer {
  championName: string;
  team: string;
  position: string;
  level: number | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  creepScore: number | null;
  wardScore: number | null;
  /** 装备中文名，按客户端给的顺序。 */
  items: string[];
  /** 可见装备的价格合计。**估算**，不是这人的真实金币。 */
  itemValue: number | null;
  spells: string[];
}

export interface LiveEvent {
  /** 客户端给的事件时间（秒）。 */
  at: number;
  type: string;
  label: string;
  /** 稳定去重键：`EventID` 优先，缺了才用「时间 + 类型 + 标签」。播报按它去重，不按时间。 */
  key: string;
  /**
   * 类型专属字段。**缺就是 undefined**——补一个默认值等于把猜测写成事实，
   * 例如把「没给 `KillStreak`」当成「三杀」。
   */
  detail?: {
    killStreak?: number;
    acingTeam?: string;
    turret?: string;
    /** 被推掉的兵营（`Barracks_T1_C1` 一类）。前缀分边，后缀不分路——认不出路就不说路。 */
    inhib?: string;
    /** 小龙的属性原值（`Fire` / `Elder` …）。缺就不说属性。 */
    dragonType?: string;
    /** 一血的获得者（`FirstBlood.Recipient`）。缺就不说谁拿的。 */
    recipient?: string;
    killer?: string;
    victim?: string;
    /** `GameEnd.Result` 的原值：`Win` / `Lose`。局内唯一能拿到胜负的地方。 */
    result?: string;
  };
}

export interface LcdFacts {
  /** 读取时间，ISO。 */
  readAt: string;
  gameTime: number | null;
  mapName: string;
  gameMode: string;
  me: ActiveFacts | null;
  self: LivePlayer[];
  enemy: LivePlayer[];
  /** 我方阵营（`ORDER` / `CHAOS`）。事件里的 `AcingTeam` / 防御塔名前缀要拿它比对；读不到就是空串。 */
  localTeam: string;
  /** 按时间排序、去重后的资源与节奏事件。 */
  events: LiveEvent[];
  /** 缺哪个端点、缺哪个字段，都记在这一句里。 */
  note: string;
}

export type LcdResult = { ok: true; facts: LcdFacts } | { ok: false; reason: string };

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const DRAGON_TYPES: Record<string, string> = {
  Fire: '火',
  Water: '水',
  Earth: '土',
  Air: '风',
  Hextech: '海克斯',
  Chemtech: '化工',
  Elder: '远古',
};

/** 小龙属性原值 → 一个字的中文名。播报模板要用，`eventLabel` 也用它，所以导出。 */
export function dragonTypeLabel(raw: string): string {
  return DRAGON_TYPES[raw] ?? raw;
}

/** 事件类型 → 中文标签。认不出的类型不硬编，直接用事件名当标签。 */
function eventLabel(type: string, raw: Record<string, unknown>): string {
  switch (type) {
    case 'DragonKill': {
      const kind = str(raw.DragonType);
      return kind ? `小龙（${dragonTypeLabel(kind)}）` : '小龙';
    }
    case 'BaronKill':
      return '大龙';
    case 'HeraldKill':
      return '峡谷先锋';
    case 'TurretKilled':
      return '推塔';
    case 'InhibKilled':
      return '推兵营';
    case 'ChampionKill':
      // 不带击杀者 / 被击杀者：那是召唤师名，只在内存里比对（`live-roster.ts`），不进任何输出。
      return '击杀';
    case 'FirstBlood':
      return '一血';
    case 'Multikill': {
      const streak = num(raw.KillStreak);
      // 没有连杀数就说「连杀」——不是每个客户端的 `Multikill` 都带 `KillStreak`。
      if (streak === null) return '连杀';
      return MULTIKILL_LABELS[Math.min(Math.max(streak, 1), 5)] ?? '连杀';
    }
    case 'Ace':
      return '团灭';
    case 'GameEnd': {
      const result = str(raw.Result);
      if (result === 'Win') return '对局结束（胜）';
      if (result === 'Lose') return '对局结束（负）';
      return '对局结束';
    }
    case 'GameStart':
      return '开局';
    case 'MinionsSpawning':
      return '小兵出兵';
    default:
      return type;
  }
}

/** 连杀的中文名。索引就是 `KillStreak`（1–5）。 */
export const MULTIKILL_LABELS: Record<number, string> = { 1: '一杀', 2: '双杀', 3: '三杀', 4: '四杀', 5: '五杀' };

/** 只留资源与节奏相关的事件类型。 */
export const LIVE_EVENT_TYPES = [
  'GameStart',
  'MinionsSpawning',
  'FirstBlood',
  'DragonKill',
  'BaronKill',
  'HeraldKill',
  'TurretKilled',
  'InhibKilled',
  'ChampionKill',
  'Multikill',
  'Ace',
  'GameEnd',
] as const;

/**
 * `eventdata` → 事件列表。按时间排序；同一个 `EventID` 只留一条（LCD 会在同一秒内重复推）。
 * `EventID` 缺失时用「时间 + 类型 + 标签」做键，宁可多留也不误删。
 */
export function parseEvents(raw: unknown): LiveEvent[] {
  const list = obj(raw).Events;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: LiveEvent[] = [];
  for (const item of list) {
    const event = obj(item);
    const type = str(event.EventName);
    if (!type || !LIVE_EVENT_TYPES.includes(type as (typeof LIVE_EVENT_TYPES)[number])) continue;
    const at = num(event.EventTime);
    if (at === null) continue;
    const label = eventLabel(type, event);
    const eventId = num(event.EventID);
    const key = eventId !== null ? `id:${eventId}` : `t:${at}:${type}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ at, type, label, key, detail: eventDetail(type, event) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * 类型专属字段。只取播报真的会用到的几个：认不出的类型不建对象，
 * 免得 `detail` 里塞一堆 undefined 让人以为「客户端给了但没值」。
 */
function eventDetail(type: string, raw: Record<string, unknown>): LiveEvent['detail'] | undefined {
  switch (type) {
    case 'Multikill': {
      const killStreak = num(raw.KillStreak);
      return killStreak === null ? undefined : { killStreak };
    }
    case 'Ace': {
      const acingTeam = str(raw.AcingTeam);
      return acingTeam ? { acingTeam } : undefined;
    }
    case 'TurretKilled': {
      const turret = str(raw.TurretKilled);
      return turret ? { turret } : undefined;
    }
    case 'InhibKilled': {
      const inhib = str(raw.InhibKilled);
      return inhib ? { inhib } : undefined;
    }
    case 'DragonKill': {
      const dragonType = str(raw.DragonType);
      const killer = str(raw.KillerName);
      if (!dragonType && !killer) return undefined;
      return { ...(dragonType ? { dragonType } : {}), ...(killer ? { killer } : {}) };
    }
    case 'HeraldKill':
    case 'BaronKill': {
      const killer = str(raw.KillerName);
      return killer ? { killer } : undefined;
    }
    case 'FirstBlood': {
      const recipient = str(raw.Recipient);
      return recipient ? { recipient } : undefined;
    }
    case 'ChampionKill': {
      const killer = str(raw.KillerName);
      const victim = str(raw.VictimName);
      return killer || victim ? { killer, victim } : undefined;
    }
    case 'GameEnd': {
      const result = str(raw.Result);
      return result ? { result } : undefined;
    }
    default:
      return undefined;
  }
}

/** `activeplayer` → 自己的资源。字段随版本增减，全部按「取不到就当没给」处理。 */
export function parseActivePlayer(raw: unknown): ActiveFacts | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = obj(raw);
  const champion = obj(root.championStats);
  const abilities = obj(root.abilities);
  const slots: Array<[string, string]> = [
    ['Q', 'Q'],
    ['W', 'W'],
    ['E', 'E'],
    ['R', 'R'],
    ['P', 'P'],
  ];
  const abilityOut: ActiveFacts['abilities'] = [];
  for (const [key, slot] of slots) {
    const entry = obj(abilities[key]);
    if (Object.keys(entry).length === 0) continue;
    const level = num(entry.abilityLevel);
    if (level === null && !str(entry.displayName)) continue;
    abilityOut.push({ slot, level, name: str(entry.displayName) });
  }
  return {
    gold: num(root.currentGold),
    level: num(root.level),
    championName: str(root.championName) || str(root.rawChampionName),
    stats: {
      attackDamage: num(champion.attackDamage),
      abilityPower: num(champion.abilityPower),
      armor: num(champion.armor),
      magicResist: num(champion.magicResist),
      moveSpeed: num(champion.moveSpeed),
      maxHealth: num(champion.maxHealth),
      critChance: num(champion.critChance),
    },
    abilities: abilityOut,
  };
}

function itemNames(raw: unknown): { names: string[]; value: number | null } {
  if (!Array.isArray(raw)) return { names: [], value: null };
  const names: string[] = [];
  let value = 0;
  let priced = false;
  for (const entry of raw) {
    const item = obj(entry);
    const name = str(item.displayName);
    if (name) names.push(name);
    const price = num(item.price);
    const count = num(item.count) ?? 1;
    if (price !== null) {
      value += price * count;
      priced = true;
    }
  }
  return { names, value: priced ? value : null };
}

/** 一位玩家 → 输出用的那一份。`isLocal` 单独算，因为 playerlist 不标谁是自己。 */
function onePlayer(raw: unknown): (LivePlayer & { summonerName: string }) | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = obj(raw);
  const championName = str(p.championName) || str(p.rawChampionName);
  if (!championName) return null;
  const scores = obj(p.scores);
  const spellsRoot = obj(p.summonerSpells);
  const spells = ['summonerSpellOne', 'summonerSpellTwo']
    .map((key) => str(obj(spellsRoot[key]).displayName))
    .filter((name) => name.length > 0);
  const items = itemNames(p.items);
  return {
    championName,
    team: str(p.team),
    position: str(p.position),
    level: num(p.level),
    kills: num(scores.kills),
    deaths: num(scores.deaths),
    assists: num(scores.assists),
    creepScore: num(scores.creepScore),
    wardScore: num(scores.wardScore),
    items: items.names,
    itemValue: items.value,
    spells,
    // 只用于把「自己」挑出来，不对外输出。
    summonerName: str(p.summonerName) || str(p.riotId),
  };
}

/**
 * `playerlist` + 自己的召唤师名 → 分好边的十个人。
 *
 * 自己不靠「第一个队」猜：用 activeplayer 的召唤师名去对 playerlist，对上谁就认谁的队。
 * 对不上（名字被隐藏、客户端改名）时退回「用第一个人的队」，并在 note 里说明。
 */
export function parsePlayers(
  raw: unknown,
  localSummonerName: string,
): { self: LivePlayer[]; enemy: LivePlayer[]; localTeam: string; note: string } {
  const list = Array.isArray(raw) ? raw : [];
  const players = list.map(onePlayer).filter((p): p is LivePlayer & { summonerName: string } => p !== null);
  if (players.length === 0) return { self: [], enemy: [], localTeam: '', note: 'playerlist 里没有玩家' };

  const local = localSummonerName
    ? players.find((p) => p.summonerName && p.summonerName === localSummonerName)
    : undefined;
  const localTeam = local?.team ?? players[0].team;
  const strip = (p: LivePlayer & { summonerName: string }): LivePlayer => {
    const { summonerName: _ignored, ...rest } = p;
    return rest;
  };
  const note = local
    ? ''
    : localSummonerName
      ? '对不上自己的召唤师名，按第一个人的队伍分边'
      : 'activeplayer 没给召唤师名，按第一个人的队伍分边';
  return {
    self: players.filter((p) => p.team === localTeam).map(strip),
    enemy: players.filter((p) => p.team !== localTeam).map(strip),
    localTeam,
    note,
  };
}

/** `allgamedata` → 时长 / 地图 / 模式。 */
export function parseGameStats(raw: unknown): { gameTime: number | null; mapName: string; gameMode: string } {
  const data = obj(obj(raw).gameData);
  return {
    gameTime: num(data.gameTime),
    mapName: str(data.mapName),
    gameMode: str(data.gameMode),
  };
}

/** 四个端点的原始答案 → 一份可以直接讲的事实。缺哪个端点就记在 note 里。 */
export function buildLcdFacts(
  parts: {
    allGameData: unknown | null;
    activePlayer: unknown | null;
    playerList: unknown | null;
    eventData: unknown | null;
  },
  readAt = new Date().toISOString(),
): LcdFacts {
  const stats = parseGameStats(parts.allGameData);
  const me = parseActivePlayer(parts.activePlayer);
  const localName = str(obj(parts.activePlayer).summonerName);
  const players = parsePlayers(parts.playerList, localName);
  const events = parseEvents(parts.eventData);

  const missing: string[] = [];
  if (parts.allGameData === null) missing.push('allgamedata');
  if (parts.activePlayer === null) missing.push('activeplayer');
  if (parts.playerList === null) missing.push('playerlist');
  if (parts.eventData === null) missing.push('eventdata');
  if (players.note) missing.push(players.note);

  // `gameData.gameTime` 缺失时用最后一条事件的时间兜底：它是客户端自己记的秒数，
  // 比拿本地时钟算更接近对局计时。两者都没有就还是 null。
  let gameTime = stats.gameTime;
  let fallback = false;
  if (gameTime === null && events.length > 0) {
    gameTime = events[events.length - 1].at;
    fallback = true;
  }

  const notes: string[] = [];
  if (missing.length > 0) notes.push(`客户端没给：${missing.join('；')}`);
  if (fallback) notes.push('对局时长按最后一条事件时间估算');

  return {
    readAt,
    gameTime,
    mapName: stats.mapName,
    gameMode: stats.gameMode,
    me,
    self: players.self,
    enemy: players.enemy,
    localTeam: players.localTeam,
    events,
    note: notes.length > 0 ? notes.join('；') : '四个端点都取到了',
  };
}

/** 一次 HTTP GET，打到本机 2999。超时 1.2 秒，宁可说没取到也不拖住轮询。 */
function lcdGet(path: string, timeoutMs = 1200): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: LCD_PORT,
        path,
        method: 'GET',
        headers: { Accept: 'application/json' },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 400) {
            reject(new Error(`${path} 应答 ${status}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error(`${path} 不是 JSON`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${path} 超时`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 读一次局内数据。不在对局时 2999 端口不会应答，这时返回一句原因而不是抛错：
 * 「对局没开始」和「接口坏了」是两件事，不能都变成异常。
 */
export class LcdClient {
  constructor(
    private readonly options: {
      get?(path: string, timeoutMs?: number): Promise<unknown>;
      readAt?(): string;
    } = {},
  ) {}

  async read(): Promise<LcdResult> {
    const get = this.options.get ?? lcdGet;
    const readAt = (this.options.readAt ?? (() => new Date().toISOString()))();

    const grab = async (path: string): Promise<unknown | null> => {
      try {
        return await get(path);
      } catch {
        return null;
      }
    };

    const [allGameData, activePlayer, playerList, eventData] = await Promise.all([
      grab(LCD_PATHS.allGameData),
      grab(LCD_PATHS.activePlayer),
      grab(LCD_PATHS.playerList),
      grab(LCD_PATHS.eventData),
    ]);

    // 四个端点全空 = 没在对局里（或对局进程已退出）。这不是部分失败。
    if (allGameData === null && activePlayer === null && playerList === null) {
      return {
        ok: false,
        reason: `局内接口没应答（127.0.0.1:${LCD_PORT}）：这一局还没开始，或对局进程已经退出`,
      };
    }

    return { ok: true, facts: buildLcdFacts({ allGameData, activePlayer, playerList, eventData }, readAt) };
  }

  /**
   * 只读 `eventdata`。乱斗局内的播报轮询走这一条（设计文档 §3.3 的唯一例外）：
   * 2 秒一拍，只花一个请求；四个端点一起读会把一局变成几百次无用的全量拉取。
   *
   * 读不到就是一句原因，不抛错——不在对局、对局进程刚退出、端点不存在（`V8` 未通过）
   * 都表现为这里返回 `ok: false`，由调用方决定是退避还是关掉这一局。
   */
  async readEvents(): Promise<{ ok: true; events: LiveEvent[] } | { ok: false; reason: string }> {
    const get = this.options.get ?? lcdGet;
    try {
      return { ok: true, events: parseEvents(await get(LCD_PATHS.eventData)) };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `eventdata 没应答（127.0.0.1:${LCD_PORT}）：${why}` };
    }
  }

  /**
   * 名单与「我是谁」：局内播报归因、团灭判定都要它（`R3.2`）。
   *
   * 两个端点都很小（`playerlist` 十行、`activeplayername` 一个字符串），所以可以挂在每一拍上。
   * `activeplayername` 失败不影响名单——那时 `localTeam` 是空串，归因会退到「未识别」，
   * 团灭也会因为分不出边而闭嘴，而不是猜一个边。
   */
  async readRoster(): Promise<{
    ok: true;
    roster: RosterEntry[];
    localTeam: string;
    meName: string;
  } | { ok: false; reason: string }> {
    const get = this.options.get ?? lcdGet;
    let roster: RosterEntry[];
    try {
      roster = parseRoster(await get(LCD_PATHS.playerList));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `playerlist 没应答（127.0.0.1:${LCD_PORT}）：${why}` };
    }
    let meName = '';
    try {
      const raw = await get(LCD_PATHS.activePlayerName);
      meName = typeof raw === 'string' ? raw : '';
    } catch {
      // 老版本没有这个端点：不致命，归因退到「未识别」。
    }
    if (!meName) {
      // 退路：`activeplayer` 里也带 summonerName，一个端点换来一次准确的归因。
      try {
        meName = str(obj(await get(LCD_PATHS.activePlayer)).summonerName);
      } catch {
        meName = '';
      }
    }
    return { ok: true, roster, localTeam: localTeamOf(roster, meName), meName };
  }
}

function itemValueText(player: LivePlayer): string {
  if (player.itemValue === null) return '装备估值客户端没给';
  return `装备估值 ${Math.round(player.itemValue)} 金`;
}

function kdaText(player: LivePlayer): string {
  if (player.kills === null || player.deaths === null || player.assists === null) return 'KDA 客户端没给';
  return `${player.kills}/${player.deaths}/${player.assists}`;
}

function playerLine(player: LivePlayer): string {
  const level = player.level === null ? '等级没给' : `${player.level} 级`;
  const cs = player.creepScore === null ? '' : `，补刀 ${player.creepScore}`;
  const items = player.items.length > 0 ? `：${player.items.join('、')}` : '';
  return `· ${positionLabel(player.position)} ${player.championName}（${level}，${kdaText(player)}${cs}，${itemValueText(
    player,
  )}）${items}`;
}

/**
 * 局内一页：自己的资源、双方阵容、最近的资源事件。
 * 只陈述与标注估算口径，不给行动指令（M7.6 的验收就是「文本里没有命令式」）。
 *
 * `extra` 是建议层补的几行（当前只有 R2.3 的双方强度），插在「说明」之前：
 * 事实在前、口径在后，读者不会把估算当成真值。
 */
export function liveLines(facts: LcdFacts, timezone?: string, extra: readonly string[] = []): string[] {
  const lines: string[] = [];
  const at = new Date(facts.readAt);
  const clockText = Number.isNaN(at.getTime())
    ? facts.readAt.slice(11, 19)
    : at.toLocaleTimeString('zh-CN', { hour12: false, timeZone: timezone });
  const map = facts.mapName || '地图客户端没给';
  lines.push(`局内（读取 ${clockText}，对局 ${clock(facts.gameTime)}，${map}）`);

  const me = facts.me;
  if (!me) {
    lines.push('我：客户端没给 activeplayer');
  } else {
    const gold = me.gold === null ? '金币客户端没给' : `金币 ${Math.round(me.gold)}`;
    const level = me.level === null ? '等级客户端没给' : `${me.level} 级`;
    const s = me.stats;
    const stats = [
      s.attackDamage === null ? '' : `AD ${Math.round(s.attackDamage)}`,
      s.abilityPower === null ? '' : `AP ${Math.round(s.abilityPower)}`,
      s.armor === null ? '' : `护甲 ${Math.round(s.armor)}`,
      s.magicResist === null ? '' : `魔抗 ${Math.round(s.magicResist)}`,
      s.moveSpeed === null ? '' : `移速 ${Math.round(s.moveSpeed)}`,
      s.critChance === null ? '' : `暴击 ${(s.critChance * 100).toFixed(0)}%`,
    ]
      .filter((part) => part.length > 0)
      .join(" / ");
    lines.push(`我：${gold}，${level}${stats ? `，${stats}` : ''}`);
    if (me.abilities.length > 0) {
      lines.push(
        `技能：${me.abilities
          .map((ability) => `${ability.slot}${ability.level === null ? '' : ability.level}`)
          .join(' ')}`,
      );
    }
  }

  const side = (title: string, players: LivePlayer[]): void => {
    if (players.length === 0) {
      lines.push(`${title}：客户端没给`);
      return;
    }
    lines.push(`${title}（${players.length} 人）`);
    for (const player of players) lines.push(playerLine(player));
  };
  side('己方', facts.self);
  side('对方', facts.enemy);

  const recent = facts.events.slice(-8);
  if (recent.length === 0) {
    lines.push(`资源与节奏：${facts.note.includes('eventdata') ? '客户端没给 eventdata' : '还没有这类事件'}`);
  } else {
    lines.push(`资源与节奏：${recent.map((event) => `${clock(event.at)} ${event.label}`).join('；')}`);
  }

  for (const line of extra) lines.push(line);

  lines.push('说明：装备价值是可见装备价格合计的估算，不是这名玩家的真实金币；敌方金币 LCD 不暴露。');
  lines.push(`数据：${facts.note}`);
  return lines;
}
