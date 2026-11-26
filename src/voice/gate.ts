/**
 * 闸门：冷却 + 去重 + 每局上限 + 最短静默的合称（设计文档 §2.5）。
 *
 * 照搬旧项目 `observe.ts` 的 `Throttle`，但口径按这一版的三条线分开——因为「分寸」的数值
 * 是产品参数，不是实现细节：峡谷 60 秒才说一句，乱斗 25 秒，云顶 90 秒，这三个数写在表里
 * 就能被测试断言，藏在 if 里就只能靠实机感觉。
 *
 * 一条实例管一局。`gameId` 变了才新建（重连沿用同一局，不重播）。
 */
import type { ModeLine } from '../modes.ts';
import { isEventKind, type Moment, type MomentKind } from './moment.ts';

/** 每局参与预算：条数上限与内容型播报之间的最短静默，来自设计文档 §2.4 的三线表。 */
export interface GateBudget {
  /** 每局硬上限。**不随话痨档位变化**，否则某一档会把一局说成直播间。 */
  cap: number;
  /** 仅约束内容型（highlight / note / encourage）的最短静默。 */
  minSilenceMs: number;
}

export const VOICE_BUDGETS: Record<ModeLine, GateBudget> = {
  // 峡谷：8–14 条 / 局，对线期本来就该闭嘴。
  rift: { cap: 16, minSilenceMs: 60_000 },
  // 乱斗：10–18 条 / 局，单局短、死亡快，人处在高频接收短信息的状态。
  aram: { cap: 22, minSilenceMs: 25_000 },
  // 云顶：6–9 条 / 局，能说的确定事件只有四类，硬找话说就是装懂。
  tft: { cap: 10, minSilenceMs: 90_000 },
  // 不支持的模式：只报进局与结束，说多了就是噪音。
  none: { cap: 4, minSilenceMs: 60_000 },
};

/**
 * 同一档位的冷却。`choice` 是 0 且**不受静默约束**：三选一窗口只有 5–6 秒，等闸门等于不说。
 * `milestone` 不设时间冷却，靠「一局每类一次」约束——进局、确认框、选秀本来就挤在一起。
 */
export const KIND_COOLDOWN_MS: Record<MomentKind, number> = {
  choice: 0,
  result: 0,
  highlight: 8_000,
  note: 30_000,
  encourage: 60_000,
  milestone: 0,
};

export type GateReason = 'duplicate' | 'milestone-once' | 'cap' | 'cooldown' | 'silence' | 'other-line';

export type GateVerdict = { ok: true } | { ok: false; reason: GateReason };

/**
 * 里程碑的「类」。没有 `facts.milestone` 时退回 `id`——两个里程碑共用同一个 id 本来就该只报一次。
 */
function milestoneKey(moment: Moment): string {
  const label = moment.facts.milestone;
  return typeof label === 'string' && label.length > 0 ? label : moment.id;
}

export class VoiceGate {
  private readonly seen = new Set<string>();
  private readonly milestones = new Set<string>();
  private readonly lastByKind = new Map<MomentKind, number>();
  private said = 0;
  private lastContentAt = Number.NEGATIVE_INFINITY;

  constructor(
    readonly line: ModeLine,
    private readonly budget: GateBudget = VOICE_BUDGETS[line],
  ) {}

  /** 这一局已经说了几条。 */
  get count(): number {
    return this.said;
  }

  /** 已说过的 id 集（排查「重连有没有重播」时用，只读副本）。 */
  get spoken(): string[] {
    return [...this.seen];
  }

  /**
   * 判一条 Moment 能不能说。**说了才记账**：被挡下的不占额度，否则一条被重复推送的候选
   * 会把这一局的预算吃掉。
   */
  admit(moment: Moment, now: number): GateVerdict {
    if (moment.line !== this.line) return { ok: false, reason: 'other-line' };
    if (this.seen.has(moment.id)) return { ok: false, reason: 'duplicate' };
    if (this.said >= this.budget.cap) return { ok: false, reason: 'cap' };

    if (moment.kind === 'milestone') {
      const key = milestoneKey(moment);
      if (this.milestones.has(key)) return { ok: false, reason: 'milestone-once' };
    }

    if (!isEventKind(moment.kind)) {
      const last = this.lastByKind.get(moment.kind);
      if (last !== undefined && now - last < KIND_COOLDOWN_MS[moment.kind]) {
        return { ok: false, reason: 'cooldown' };
      }
      if (now - this.lastContentAt < this.budget.minSilenceMs) {
        return { ok: false, reason: 'silence' };
      }
    }

    this.seen.add(moment.id);
    this.said += 1;
    this.lastByKind.set(moment.kind, now);
    if (moment.kind === 'milestone') this.milestones.add(milestoneKey(moment));
    if (!isEventKind(moment.kind)) this.lastContentAt = now;
    return { ok: true };
  }
}
