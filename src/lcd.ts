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
import { positionLabel } from './modes.ts';

/** 官方固定端口。客户端一进对局就监听，退出即关。 */
export const LCD_PORT = 2999;

export const LCD_PATHS = {
  allGameData: '/liveclientdata/allgamedata',
  activePlayer: '/liveclientdata/activeplayer',
  playerList: '/liveclientdata/playerlist',
  eventData: '/liveclientdata/eventdata',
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

/** 事件类型 → 中文标签。认不出的类型不硬编，直接用事件名当标签。 */
function eventLabel(type: string, raw: Record<string, unknown>): string {
  switch (type) {
    case 'DragonKill': {
      const kind = str(raw.DragonType);
      return kind ? `小龙（${DRAGON_TYPES[kind] ?? kind}）` : '小龙';
    }
    case 'BaronKill':
      return '大龙';
    case 'HeraldKill':
      return '峡谷先锋';
    case 'TurretKilled':
      return '推塔';
    case 'ChampionKill': {
      const killer = str(raw.KillerName);
      const victim = str(raw.VictimName);
      return killer && victim ? `击杀（${killer} → ${victim}）` : '击杀';
    }
    case 'FirstBlood':
      return '一血';
    case 'GameStart':
      return '开局';
    case 'MinionsSpawning':
      return '小兵出兵';
    default:
      return type;
  }
}

/** 只留资源与节奏相关的事件类型。 */
export const LIVE_EVENT_TYPES = [
  'GameStart',
  'MinionsSpawning',
  'FirstBlood',
  'DragonKill',
  'BaronKill',
  'HeraldKill',
  'TurretKilled',
  'ChampionKill',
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
    const key = num(event.EventID) !== null ? `id:${num(event.EventID)}` : `t:${at}:${type}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ at, type, label });
  }
  return out.sort((a, b) => a.at - b.at);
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
