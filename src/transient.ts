/**
 * 本局内存态：数据陈旧度、资源间隔、见过的强化（对齐 `cortico-world-lol` 的 `lol_transient`）。
 *
 * 为什么单列一个工具而不是塞进 `coach_live`：`coach_live` 回答「现在是什么样」，这一层回答
 * 「这份数据有多旧」。两者混在一起，人会把「没刷新」读成「局面没变」。
 *
 * 三条硬口径（与 `cortico-world-lol` 一致，也是合规面最容易被踩的一条）：
 *   1. **陈旧度不是战场事实**。只说「这条数据已 N 秒没更新」，禁止写成「对面消失了 / 在埋伏」。
 *      接口字段没刷新与人不在了是两件事。
 *   2. **用对局钟，不用挂钟**。客户端暂停时 `gameTime` 冻住、挂钟照走，那段时间不该算进陈旧度；
 *      `gameTime` 读不到才退回墙钟，并在说明里写明用哪把尺子。
 *   3. **不硬编码刷新间隔**。野怪、大龙、兵线的周期随版本变，包内无法核实，所以一条都不给。
 *
 * 纯模块：不读时钟、不进网络。上一拍的状态由调用方存着传进来。
 */
import type { LiveEvent } from './lcd.ts';

/** 只跟这三项：它们每局都在变，停住才有意义。 */
export type TransientFieldKey = 'gold' | 'level' | 'teamKills';

export interface TransientField {
  /** 上一次读到的值，直接当句子用（`320` / `12` / `8/3/9`）。 */
  value: string;
  /**
   * 这个值**最近一次变化**时的对局钟秒数。从没变过就是第一次读到的那个时刻。
   * `null` 表示记下基线的那一拍没有对局钟——这一项没有可信的「多久没变」。
   */
  sinceGameTime: number | null;
}

export interface TransientState {
  /** 读到这份状态时的对局钟秒数；客户端没给就是 `null`。 */
  gameTime: number | null;
  fields: Partial<Record<TransientFieldKey, TransientField>>;
  /** 这是第几次比。第一次只记基线，不声称「多久没变」。 */
  samples: number;
}

export interface TransientReading {
  gameTime: number | null;
  gold: number | null;
  level: number | null;
  /** 我方总击杀（`playerlist` 己方五人相加）。**不是**我自己的 KDA：LCD 的 `playerlist` 不标谁是本人。 */
  teamKills: number | null;
}

function valueText(value: number | null, fallback = '没给'): string {
  return value === null ? fallback : String(Math.round(value));
}

/**
 * 上一拍 → 这一拍。变化的那项把 `sinceGameTime` 推到现在，没变的保留原时刻。
 *
 * `gameTime` 读不到时基线记 `null`（不是 0）：下一拍读到对局钟时，仍然不能拿「0 之后」当
 * 「第一次看到这个值之后」——那会给出一个自信但错误的秒数。这一项会单独说「没基线」。
 */
export function advance(prev: TransientState | null, reading: TransientReading): TransientState {
  const now = reading.gameTime;
  const next: TransientState = { gameTime: reading.gameTime, fields: {}, samples: (prev?.samples ?? 0) + 1 };
  const put = (key: TransientFieldKey, value: string): void => {
    if (!value) return;
    const before = prev?.fields[key];
    next.fields[key] = before && before.value === value ? before : { value, sinceGameTime: now };
  };
  put('gold', reading.gold === null ? '' : valueText(reading.gold));
  put('level', reading.level === null ? '' : valueText(reading.level));
  put('teamKills', reading.teamKills === null ? '' : valueText(reading.teamKills));
  return next;
}

/** 秒数 → 人话。「90 秒」比「1 分 30 秒」短，超过两分钟才换成分。 */
export function ageText(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  if (whole < 120) return `${whole} 秒`;
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return s === 0 ? `${m} 分` : `${m} 分 ${s} 秒`;
}

function clockText(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 资源类事件：问「上一波资源之后过了多久」时只看这几类。 */
const OBJECTIVE_TYPES: readonly string[] = ['DragonKill', 'BaronKill', 'HeraldKill', 'TurretKilled', 'InhibKilled'];

/** 最后一条资源事件。没有就返回 `null`——不拿「开局」冒充一条资源。 */
export function lastObjective(events: readonly LiveEvent[]): LiveEvent | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (OBJECTIVE_TYPES.includes(events[i].type)) return events[i];
  }
  return null;
}

export interface TransientInput {
  state: TransientState;
  /** 这一拍读到的时刻（墙钟 `HH:mm:ss`），只写在首行，用来分辨「读的是什么时候」。 */
  readAt: string;
  /** 本局全部事件（`eventdata` 本来就是累积的）。 */
  events: readonly LiveEvent[];
  /** 自己在名单里是不是「在等复活」；`null` 表示客户端没给这个字段。 */
  selfDead: boolean | null;
  /** 客户端给的复活剩余秒数；没给就是 `null`。 */
  respawnSec: number | null;
  /** 本局见过的强化（名字 + 出现时刻），海克斯才有。 */
  augments: ReadonlyArray<{ name: string; at: string }>;
  /** 第一次比时的说明。 */
  note: string;
}

/**
 * 这一层的正文。**每一项都写「读到了什么 + 多久没变」**，不写「这意味着什么」。
 */
export function transientLines(input: TransientInput): string[] {
  const { state } = input;
  const gameTime = state.gameTime;
  const head =
    gameTime === null
      ? `本局内存态（读取 ${input.readAt}；对局钟读不到，陈旧度这一项不给）`
      : `本局内存态（对局 ${clockText(gameTime)}，读取 ${input.readAt}）`;
  const lines = [head];

  const age = (field: TransientField): string => {
    // 项自己的基线缺失：这一项不说秒数，哪怕这一拍已经读到了对局钟。
    if (field.sinceGameTime === null) return '这一项没有对局钟基线，算不出多久没变';
    if (gameTime === null) return '对局钟读不到，算不出多久没变';
    const seconds = gameTime - field.sinceGameTime;
    if (seconds <= 0) return '刚变过';
    return `${clockText(field.sinceGameTime)} 之后没变（已 ${ageText(seconds)}）`;
  };

  const labels: Array<[TransientFieldKey, string]> = [
    ['gold', '金币'],
    ['level', '等级'],
    ['teamKills', '我方击杀'],
  ];
  const parts: string[] = [];
  for (const [key, label] of labels) {
    const field = state.fields[key];
    if (!field) continue;
    parts.push(`${label} ${field.value}：${age(field)}`);
  }
  if (state.samples <= 1) {
    // 第一拍只说「记下了什么」：同一份数据只比过一次时，任何「N 秒没变」都是编出来的。
    lines.push(
      parts.length > 0
        ? `数据停留：${parts.join('；')}（这一拍只记了基线，下一次读才有「多久没变」）`
        : '数据停留：这一次只记了基线，下一次读才有「多久没变」',
    );
  } else if (parts.length > 0) {
    lines.push(`数据停留：${parts.join('；')}`);
  } else {
    lines.push('数据停留：客户端没给金币 / 等级 / 我方击杀，这一项不给');
  }

  const objective = lastObjective(input.events);
  if (!objective) {
    lines.push('资源：这一局还没有资源事件（不是「没有资源」，是还没有）。');
  } else if (gameTime === null) {
    lines.push(`资源：上一条是 ${objective.label}（${clockText(objective.at)}）；对局钟读不到，过了多久不给。`);
  } else {
    const seconds = Math.max(0, gameTime - objective.at);
    lines.push(`资源：上一条是 ${objective.label}（${clockText(objective.at)}），之后过了 ${ageText(seconds)}。`);
  }

  if (input.selfDead === null) {
    lines.push('自己：客户端没给「在等复活」这个字段。');
  } else if (!input.selfDead) {
    lines.push('自己：不在等复活。');
  } else if (input.respawnSec === null) {
    lines.push('自己：在等复活；复活剩余秒数客户端没给。');
  } else {
    lines.push(`自己：在等复活，客户端给了 ${Math.max(0, Math.round(input.respawnSec))} 秒（读到时刻）。`);
  }

  if (input.augments.length > 0) {
    lines.push(`本局见过的强化（${input.augments.length} 张）：${input.augments.map((item) => `${item.name}（${item.at}）`).join('、')}`);
  }

  lines.push('口径：只报数据新旧，不推断人在做什么；暂停时对局钟不动，这段时间不计入陈旧度。');
  if (input.note) lines.push(`说明：${input.note}`);
  return lines;
}
