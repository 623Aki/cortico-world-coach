/**
 * 海克斯大乱斗的"本轮三选一"状态机。
 *
 * 只做一件事：把 icreate 日志里不断重推的 693 / 694 压成「现在这三个候选是什么、选了哪个」。
 * 不碰网络、不判断强弱——那是建议层的事，而建议要由模型据数据给，不写死在包里。
 *
 * 日志是跨对局的全局流（同一个文件里也有云顶事件），所以这里只认本模式的两条事件，
 * 且用「候选清空」而不是时间来判断一轮结束——时间是客户端给的，重推顺序不保证。
 */
import {
  CMD_CANDIDATES,
  CMD_PICK,
  CMD_PLAYERS,
  decryptLine,
  filledCandidates,
  localPlayerOf,
  parseEvent,
  parseLogLine,
  pickedIndexOf,
  readFrom,
  rosterOf,
  type RosterPlayer,
} from './icreate.ts';

/** 本局自己是谁、玩什么。随机化模式里英雄每局都不同，所以只在局内有效，不能跨局留存。 */
export interface MayhemSelf {
  /** 英雄 api 名，如 `Zed`。 */
  heroName: string;
  /** 当前段位，如 `EMERALD`；没给就是空串。 */
  rank: string;
}

/** 本轮现状。`candidates` 为空表示现在没有待选的三张牌。 */
export interface MayhemSnapshot {
  /** 卡位顺序，只含有名字的位。 */
  candidates: string[];
  /** 候选最近一次出现的时间（日志时间，`YYYY-MM-DD HH:mm:ss.SSS`）。 */
  offeredAt: string;
  /** 最近一次选择。选完之后 `candidates` 会被清空，这里留着「选了什么」备查。 */
  chosen: { index: number; name: string | null; at: string } | null;
  /** 本局的自己。拿不到就是 null——不猜英雄。 */
  me: MayhemSelf | null;
  /** 双方十个人各玩什么（631 名单）。拿不到就是空数组，不补空位。 */
  players: RosterPlayer[];
}

/** 一次状态变化。调用方据此决定要不要推送。 */
export type MayhemTransition =
  | { kind: 'offered'; names: string[]; at: string }
  | { kind: 'picked'; index: number; name: string | null; at: string }
  | { kind: 'cleared'; at: string };

export function emptySnapshot(): MayhemSnapshot {
  return { candidates: [], offeredAt: '', chosen: null, me: null, players: [] };
}

/** `2026-11-26 00:11:21.790` → 毫秒。Windows 日志里是本地时间，没有时区。 */
export function logTime(at: string): number {
  const parsed = Date.parse(at.replace(' ', 'T'));
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** 从日志尾部往前读，把新行喂给状态机。`read` 可注入，测试因此不需要真日志。 */
export class MayhemTracker {
  private state: MayhemSnapshot = emptySnapshot();
  private offset: number;

  constructor(
    private readonly opts: {
      path: string;
      key: Buffer;
      /** 从哪个字节开始读。默认从当前末尾，也就是只看新的。 */
      from?: number;
      read?: (path: string, offset: number) => { lines: string[]; offset: number };
    },
  ) {
    this.offset = opts.from ?? 0;
  }

  snapshot(): MayhemSnapshot {
    return {
      candidates: [...this.state.candidates],
      offeredAt: this.state.offeredAt,
      chosen: this.state.chosen,
      me: this.state.me,
      players: [...this.state.players],
    };
  }

  /** 读一次新增的行，返回这段时间里发生的转移。没有新增就是空数组。 */
  poll(): MayhemTransition[] {
    const read = this.opts.read ?? readFrom;
    const chunk = read(this.opts.path, this.offset);
    this.offset = chunk.offset;
    const transitions: MayhemTransition[] = [];

    for (const line of chunk.lines) {
      const parsed = parseLogLine(line);
      if (!parsed) continue;
      const text = decryptLine(parsed.cipher, this.opts.key);
      if (text === null) continue;
      const event = parseEvent(text, parsed.at);
      if (!event) continue;

      if (event.cmd === CMD_PLAYERS) {
        // 名单每局重排一次，只在局内可信。整份名单留着是为了回答「双方在玩什么」，
        // 但只取英雄名与队伍：PUUID 与召唤师名不读、不存、不输出。
        const roster = rosterOf(event);
        if (roster.length === 0) continue;
        const local = localPlayerOf(event);
        this.state = {
          ...this.state,
          players: roster,
          me: local ? { heroName: local.heroName, rank: local.rank } : this.state.me,
        };
        continue;
      }

      if (event.cmd === CMD_CANDIDATES) {
        const names = filledCandidates(event);
        if (names.length === 0) {
          // 客户端把候选取走之后会推一条全空——这就是「这一轮结束了」。
          if (this.state.candidates.length > 0) {
            this.state = { ...this.state, candidates: [], offeredAt: '' };
            transitions.push({ kind: 'cleared', at: parsed.at });
          }
          continue;
        }
        const unchanged =
          names.length === this.state.candidates.length &&
          names.every((name, i) => name === this.state.candidates[i]);
        if (unchanged) continue; // 同一条会重推两次，只报第一次
        this.state = { ...this.state, candidates: names, offeredAt: parsed.at };
        transitions.push({ kind: 'offered', names, at: parsed.at });
        continue;
      }

      if (event.cmd === CMD_PICK) {
        const index = pickedIndexOf(event);
        if (index === null) continue;
        const name = this.state.candidates[index] ?? null;
        this.state = { ...this.state, candidates: [], offeredAt: '', chosen: { index, name, at: parsed.at } };
        transitions.push({ kind: 'picked', index, name, at: parsed.at });
      }
    }
    return transitions;
  }

  /** 本轮候选还有效吗。候选超过 `maxAgeMs` 没更新，就不能再当"现在可选"来讲。 */
  fresh(now: number, maxAgeMs = 60_000): boolean {
    if (this.state.candidates.length === 0) return false;
    const at = logTime(this.state.offeredAt);
    return at > 0 && now - at <= maxAgeMs;
  }
}
