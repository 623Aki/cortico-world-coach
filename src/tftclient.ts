/**
 * 云顶独立版（国服 `TFTTencentClient.exe`）在不在对局里。
 *
 * 为什么不能读 gameflow：实测（2026-11-26）TFT 独立版的排队、确认、对局**都不写** LoL 的
 * `/lol-gameflow`——`phase` 恒为 `None`、`session` 与 `lobby` 与 `matchmaking` 全 404、
 * `/lol-tft/*` 也全 404。它复用同一个 LCU 端口，但只把它当登录态通道，不把这局的阶段写进去。
 *
 * 唯一还在动的字段是 LoL 客户端的**在线状态**（`/lol-chat/v1/me` 的 `lol.gameStatus`）：
 * 这份 presence 由账号维度回流，云顶开局时好友能看到「正在玩云顶之弈」，LoL 客户端读到的同一份
 * 也就跟着变。所以这里读它，并且只在 LoL 自己**没有**在局内时才敢把它算到 TFT 头上。
 *
 * 一条重要陷阱：`queueId` / `gameMode` 在 `outOfGame` 时**保留上一局的值**（实测大厅里还是
 * `queueId=2400`、`gameMode=KIWI`、`gameId=9011…`）。所以判局内只看 `gameStatus`，
 * 绝不看 queueId——否则一进大厅就会说「正在海克斯大乱斗」。
 */
import { kindLabel, queueKindOf, type QueueKind } from './modes.ts';

/** 在线状态的端点。同一份数据也带着等级、段位，所以只取需要的四个字段。 */
export const TFT_PRESENCE_PATH = '/lol-chat/v1/me';

/** 从 presence 里取出来的那一点东西。字段名与客户端一致，方便排查时对着原始应答看。 */
export interface TftPresence {
  /** `outOfGame` / `inGame` / `championSelect` / `spectating`… 只有 `inGame` 算在对局里。 */
  gameStatus: string;
  /** `KIWI`（云顶的内部代号）。注意海克斯大乱斗也用 KIWI，所以它不能单独当判据。 */
  gameMode: string;
  /** `outOfGame` 时是上一局的残留，不能当「正在打这一局」用。 */
  queueId: number | null;
  gameId: number | null;
}

export type TftPhase = 'absent' | 'lobby' | 'matchmaking' | 'ingame';

export interface TftState {
  kind: TftPhase;
  /** 一句话结论，直接进面板与 `coach_state`。 */
  label: string;
  /** 凭什么这么判。缺数据时这里说明缺的是哪一份，而不是含糊地说「未知」。 */
  why: string;
  /** 局内时的队列归类；判不出来是 null。 */
  queueKind: QueueKind | null;
  /** 队列号与客户端自己写的模式名（独立版只在日志里给）。 */
  queueId: number | null;
  queueName: string;
  /** 局内阶段：planning / combat / draft；非局内是空串。 */
  phase: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function count(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * `/lol-chat/v1/me` → 四个字段。`lol` 子树缺失（客户端还没登录完成）时返回 null，
 * 调用方据此说「读不到在线状态」，不猜。
 */
export function parseTftPresence(raw: unknown): TftPresence | null {
  if (!raw || typeof raw !== 'object') return null;
  const lol = (raw as Record<string, unknown>).lol;
  if (!lol || typeof lol !== 'object') return null;
  const body = lol as Record<string, unknown>;
  return {
    gameStatus: text(body.gameStatus),
    gameMode: text(body.gameMode),
    queueId: count(body.queueId),
    gameId: count(body.gameId),
  };
}

/**
 * 三态判定。`lolInGame` 是 LoL 自己的 gameflow 结论——它说在局内时，presence 的 `inGame`
 * 一定是那一局的，不能算到 TFT 头上（两个人不能同时玩，但两者共用同一个账号的 presence）。
 */
export function judgeTftState(input: {
  presence: TftPresence | null;
  /** TFT 客户端进程在不在。不在就没什么可判的。 */
  clientUp: boolean;
  /** LoL 的 gameflow 是否判定在局内。 */
  lolInGame: boolean;
}): TftState {
  if (!input.clientUp) {
    return { kind: 'absent', label: '没在跑', why: 'TFT 客户端没运行', queueKind: null, queueId: null, queueName: '', phase: '' };
  }
  if (input.lolInGame) {
    // 同一账号不会同时打两局；LoL 在局内时，presence 的 inGame 属于 LoL。
    return { kind: 'lobby', label: '大厅', why: '英雄联盟在打一局，云顶没在打', queueKind: null, queueId: null, queueName: '', phase: '' };
  }
  if (!input.presence) {
    return {
      kind: 'lobby',
      label: '大厅',
      why: '在线状态读不到（客户端可能还在登录），无法判断是否在局内',
      queueKind: null,
      queueId: null,
      queueName: '',
      phase: '',
    };
  }
  if (input.presence.gameStatus !== 'inGame') {
    return {
      kind: 'lobby',
      label: '大厅',
      why: `在线状态 ${input.presence.gameStatus || '没给'}`,
      queueKind: null,
      queueId: null,
      queueName: '',
      phase: '',
    };
  }
  // 到这里：LoL 不在局内，账号状态却是 inGame → 只可能是云顶这一局。
  // 队列号可能缺（独立版不给），缺了就只说「局内」，不编队列名。
  const kind = input.presence.queueId === null ? null : queueKindOf(input.presence.queueId, null);
  const tft = kind !== null && kind.startsWith('tft-') ? kind : null;
  return {
    kind: 'ingame',
    label: '局内',
    why: tft
      ? `在线状态 inGame，队列 ${kindLabel(tft)}`
      : input.presence.queueId === null
        ? '在线状态 inGame（客户端没给队列号）'
        : `在线状态 inGame（队列号 ${input.presence.queueId} 不在云顶段）`,
    queueKind: tft,
    queueId: input.presence.queueId,
    queueName: '',
    phase: '',
  };
}

/** 面板与 `coach_state` 用的一行。 */
export function tftLine(state: TftState): string {
  return `云顶：${state.label}（${state.why}）`;
}
