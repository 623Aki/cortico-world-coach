/**
 * 本局流水：`coach_events` 的数据底座（对齐 `cortico-world-lol` 的 `lol_events`）。
 *
 * 为什么要有这一层：播报是「它主动说」，说过就只剩一条 `coach.moment`；人问「刚才那波到底怎么了」
 * 时没有任何可查的东西——`coach_live` 只给最近 8 条资源事件。所以把局内看到的每一件事按时间记一份，
 * 缺口由 `coach_events` 去查。**这不是第二个播报通道**：流水只记录，不推送、不过闸门。
 *
 * 三条口径：
 *   1. 只记**客户端给的已发生事实**（事件时间、阶段变化、连接状态），不推断、不补时间；
 *   2. 一条事件只记一次（按 LCD 的 `EventID` 去重），重连不重复记；
 *   3. 有界（{@link HISTORY_MAX} 条），换局清空——这是「本局」流水，不是账本（账本在 `ledger.ts`）。
 *
 * 纯模块：不读时钟（`at` 由调用方给）、不碰网络、不认识 World。
 */
import type { LiveEvent } from './lcd.ts';

/** 流水里记哪一类事。 */
export type HistoryKind = 'event' | 'phase' | 'link';

export interface HistoryEntry {
  /** 自增序号，页面与回执按它排（同一毫秒内也不会乱）。 */
  seq: number;
  /** 去重键：局内事件用 LCD 的 `EventID`，阶段与上下线用调用方给的稳定串。 */
  key: string;
  kind: HistoryKind;
  /** 局内事件是 `mm:ss`；阶段与上下线是墙钟 `HH:mm:ss`。两种时刻不混算，句子里写明是哪一种。 */
  at: string;
  /** 一行事实，不带召唤师名，不带指令。 */
  label: string;
  /** 重要度：3 = 这一局的关键节点，2 = 值得一提，1 = 补充。筛选只按它，不按类型硬编码。 */
  importance: 1 | 2 | 3;
  /** 客户端事件名（`DragonKill` 一类）；阶段与上下线为 `phase` / `link`。 */
  eventType: string;
  /** 这一条后来变成了播报没有。只记事实，不复述当时说的原话（§13.5）。 */
  said: boolean;
}

/** 服务端最多留这么多条。一局最多几十条；留 200 是为了「半场接入 + 长局」也不丢开头。 */
export const HISTORY_MAX = 200;

/** 事件的默认重要度。认不出的类型记 1——不确定的事不该被筛成关键节点。 */
export function importanceOf(event: LiveEvent): 1 | 2 | 3 {
  switch (event.type) {
    case 'ChampionKill': {
      const streak = event.detail?.killStreak ?? 0;
      return streak >= 3 ? 3 : 2;
    }
    case 'Ace':
    case 'BaronKill':
    case 'InhibKilled':
    case 'GameEnd':
      return 3;
    case 'FirstBlood':
    case 'DragonKill':
    case 'HeraldKill':
    case 'TurretKilled':
      return 2;
    default:
      return 1;
  }
}

export class MatchHistory {
  private entries: HistoryEntry[] = [];
  private seq = 0;
  private readonly seen = new Set<string>();

  /** 换局清空。`startVoice` 里调一次，与闸门、游标同一处重置。 */
  reset(): void {
    this.entries = [];
    this.seq = 0;
    this.seen.clear();
  }

  get size(): number {
    return this.entries.length;
  }

  all(): readonly HistoryEntry[] {
    return this.entries;
  }

  /**
   * 记一条。同一个 `key` 再来一次直接丢掉（LCD 会在同一秒重推，重连也会把同一批事件再读一遍）。
   * 返回记下的那一条，重复时返回 `null`。
   */
  add(entry: Omit<HistoryEntry, 'seq' | 'said'> & { said?: boolean }): HistoryEntry | null {
    if (this.seen.has(entry.key)) return null;
    this.seen.add(entry.key);
    this.seq += 1;
    const next: HistoryEntry = { ...entry, seq: this.seq, said: entry.said === true };
    this.entries.push(next);
    if (this.entries.length > HISTORY_MAX) this.entries.splice(0, this.entries.length - HISTORY_MAX);
    return next;
  }

  /**
   * 标一条为「已播报」。找不到就算了——被闸门挡下的事件本来就没有播报，
   * 那正是「沉默是设计的一部分」在流水里的样子。
   */
  markSaid(key: string): void {
    const hit = this.entries.find((entry) => entry.key === key);
    if (hit) hit.said = true;
  }

  /** 按类型与重要度筛，`limit` 取**最近**的 N 条（人问的是「刚才」，不是「开局」）。 */
  query(opts: { kind?: HistoryKind | 'all'; minImportance?: number; limit?: number } = {}): HistoryEntry[] {
    const kind = opts.kind ?? 'all';
    const min = Math.max(1, Math.min(3, opts.minImportance ?? 1));
    const limit = Math.max(1, opts.limit ?? 20);
    const hits = this.entries.filter((entry) => (kind === 'all' || entry.kind === kind) && entry.importance >= min);
    return hits.slice(Math.max(0, hits.length - limit));
  }
}

/**
 * 流水 → 回执的正文行。**重要度不加标签**，只把「已播报」标出来：
 * 人真正想知道的是「这件事它说没说」，而不是一个 1–3 的数字。
 */
export function historyLines(entries: readonly HistoryEntry[]): string[] {
  return entries.map((entry) => {
    const mark = entry.said ? '（已播报）' : '';
    return `${entry.at} ${entry.label}${mark}`;
  });
}

/** 筛选项 → 一句人话，写在回执首行，免得人以为「就这些」。 */
export function filterNote(kind: HistoryKind | 'all', minImportance: number): string {
  const kindText = kind === 'all' ? '全部' : kind === 'event' ? '局内事件' : kind === 'phase' ? '阶段变化' : '连接变化';
  return `${kindText}，重要度 ≥${minImportance}`;
}
