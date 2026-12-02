/**
 * `Moment` —— 一次「可以开口」的事实，说话层唯一的数据形状（设计文档 §2.5）。
 *
 * 字段是设计约束，不是建议：少一个字段，下游就会出现「模型自己编一句」的分支。特别是
 * `text` 与 `facts` 必须分开——`text` 是可直接说出口的成句（模型默认照说，不重写），
 * `facts` 是原始事实（想改写或回答追问时用）。混在一起的后果是同一句话十次十个样。
 *
 * 这个模块只有类型与纯函数：不读时钟（`at` 由调用方给）、不碰网络、不认识 World。
 */
import type { ModeLine } from '../modes.ts';

/** 决定档位与句式。`choice` 是唯一可插队的；`result` 是一局的终点。 */
export type MomentKind = 'highlight' | 'note' | 'encourage' | 'choice' | 'milestone' | 'result';

/** 闸门档位：3 = 现在就值得看，2 = 值得看一眼，1 = 补充。 */
export type MomentWeight = 1 | 2 | 3;

/** 谁占了便宜。`none` 是「不分边」——不是「不知道」。 */
export type MomentSide = 'ours' | 'theirs' | 'none';

/**
 * 话术形态（设计文档 §13.2 / `SH9`）。
 *
 * - `verbatim`：正文就是成品句，措辞自由在这类上关闭。抢窗口的句子用它。
 * - `fact`：第一行是事实（成句），第二行是「可参考这样说」的措辞建议。人格在这里起作用。
 * - `ledger`：多行字段清单，只给人查，不做人格化。
 */
export type SpeechTier = 'verbatim' | 'fact' | 'ledger';

/**
 * 照说的白名单。**只有这两个**，测试断言「集合之外的一律不是 verbatim」——
 * 否则图省事把一切都标成照说，就退回了「模板写死」的老状态（§13.2 第一条硬规则）。
 */
export const VERBATIM_KINDS: readonly MomentKind[] = ['choice', 'milestone'];

/** 台账档：数据本就不该人格化。 */
export const LEDGER_KINDS: readonly MomentKind[] = ['result'];

export interface Moment {
  /** 去重键。一局内不清空，换局（`gameId` 变）才清。 */
  id: string;
  line: ModeLine;
  kind: MomentKind;
  weight: MomentWeight;
  side: MomentSide;
  /** 事实行：可直接说出口的成句（陈述已发生的事 + 最多一句情绪）。 */
  text: string;
  /**
   * 参考措辞（`fact` 档才有）。由当前口吻（`voiceProfile`）生成，整行可删——
   * 删掉之后 `text` 仍是一句完整的、带全部数字与分边的事实。
   */
  hint?: string;
  /** 话术形态。缺省按 `kind` 推（见 `speechOf`），调用方只有特例才显式写。 */
  speech?: SpeechTier;
  /** 原始事实（谁 / 什么 / 多久 / 数值），供模型自由改写或回答追问。 */
  facts: Record<string, unknown>;
  /** 可选：一句问信息的话（云顶主力，其余线基本不用）。 */
  ask?: string;
  /** 局内时刻 `mm:ss`（客户端口径）。客户端没给时写 `--:--`，不写 `00:00` 冒充。 */
  at: string;
}

/** 这一条属于哪一档。`speech` 显式写了就用它，否则按 `kind` 推。 */
export function speechOf(moment: Pick<Moment, 'kind' | 'speech'>): SpeechTier {
  if (moment.speech) return moment.speech;
  if (VERBATIM_KINDS.includes(moment.kind)) return 'verbatim';
  if (LEDGER_KINDS.includes(moment.kind)) return 'ledger';
  return 'fact';
}

/**
 * 每个档位的基础权重。权重只影响同一拍内多条 Moment 的出场顺序，不替代闸门——
 * 冷却与上限按 `kind` 判，见 `gate.ts`。
 */
export const KIND_WEIGHTS: Record<MomentKind, MomentWeight> = {
  choice: 3,
  result: 3,
  highlight: 3,
  note: 2,
  encourage: 1,
  milestone: 1,
};

/**
 * 同优先级先到先说。设计文档给的是 `choice > highlight > note > encourage > milestone`；
 * `result` 是终点事件，与 `choice` 同级并排在其后（它一局只会来一次，不需要抢窗口）。
 */
export const KIND_PRIORITY: readonly MomentKind[] = ['choice', 'result', 'highlight', 'note', 'encourage', 'milestone'];

/** 事件型：由外部事实触发、一局就那几次，只用 `id` 去重，不套时间闸门（§2.5 的硬规则）。 */
export const EVENT_KINDS: readonly MomentKind[] = ['choice', 'milestone', 'result'];

export function isEventKind(kind: MomentKind): boolean {
  return EVENT_KINDS.includes(kind);
}

/** FNV-1a 32 位，够短也够稳；只用于「没有事件 ID」时的去重键，不做安全用途。 */
function stableHash(seed: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * 去重键：`事件ID` 优先；没有就用 `时间 + 类型 + 主客体` 的哈希。
 *
 * 客户端给的 ID（icreate 的 `693`/`694`）是天然的「同一件事」，比任何启发式都准。
 * 没有 ID 的那些（进局、确认框）用哈希，但仍然要调用方把 `subject` 写成稳定字符串——
 * 别把当前时间戳塞进去，那样同一个里程碑每次都是新 ID，去重就失效了。
 */
export function momentId(parts: {
  eventId?: string | number | null;
  at: string;
  kind: MomentKind;
  subject: string;
}): string {
  if (parts.eventId !== undefined && parts.eventId !== null && String(parts.eventId) !== '') {
    return `evt:${parts.eventId}`;
  }
  return `h:${stableHash(`${parts.at}|${parts.kind}|${parts.subject}`)}`;
}

/** 同一拍内多条 Moment 的出场顺序：优先级高的先，同级保持传入顺序（先到先说）。 */
export function sortByPriority(moments: readonly Moment[]): Moment[] {
  const rank = (kind: MomentKind): number => {
    const index = KIND_PRIORITY.indexOf(kind);
    return index < 0 ? KIND_PRIORITY.length : index;
  };
  return moments
    .map((moment, index) => ({ moment, index }))
    .sort((a, b) => rank(a.moment.kind) - rank(b.moment.kind) || a.index - b.index)
    .map((item) => item.moment);
}
