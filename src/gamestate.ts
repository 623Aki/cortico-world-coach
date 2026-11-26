/**
 * 「这一局还在不在」的判定：把客户端的 phase 收成三态，供工具、事件与面板共用。
 *
 * 为什么单独一层：这个判断原来散在三处（`stateText` 里写死 `phase === 'InProgress'`、
 * `syncMayhem` 里写死一次、面板再写一次），三处对「结算」的处理各不相同。收成一个纯函数之后，
 * 「局内 / 已结束·结算中 / 不在对局」只有一个答案。
 *
 * 实测（国服 16.23，2026-11-26）：
 *   - 海克斯大乱斗的完整链是 InProgress → PreEndOfGame → EndOfGame → None，**不经过 WaitingForStats**；
 *   - 结算前 / 结算阶段 `gameData.queue` 还在，模式名仍可读，到 None 才清空；
 *   - `/lol-end-of-game/v1/state` 局内答 404，结算阶段才有内容；
 *   - `gameData.gameTime` 在国服局内是缺的，不能拿它算时长或判结束；
 *   - icreate 的 646 每 3–8 秒推一次（局内快照），**不是**结束信号。
 */
export type GameStateKind = 'in-game' | 'settling' | 'idle';

export interface GameState {
  kind: GameStateKind;
  /** 给人看的标签，如「局内」「已结束·结算前」。 */
  label: string;
  /** 判定依据，写进 coach_state / coach_health，便于对账。 */
  why: string;
}

/** 客户端认为「这一局正在打」的三个阶段。`GameStart` 是载入，`Reconnect` 是掉线重连。 */
const IN_GAME: Record<string, string> = {
  GameStart: '局内（载入中）',
  InProgress: '局内',
  Reconnect: '局内（重连中）',
};

/**
 * 已经打完、但还没回到大厅。这四个都算「本局已结束」，区别只在结算走到哪一步。
 * 云顶与海克斯都走 PreEndOfGame → EndOfGame；`WaitingForStats` 在国服的大乱斗里没抓到过，
 * 但客户端文档里有这条，留着不亏。
 */
const SETTLING: Record<string, string> = {
  WaitingForStats: '已结束·统计中',
  PreEndOfGame: '已结束·结算前',
  EndOfGame: '已结束·结算',
  TerminatedInError: '异常结束',
};

/**
 * 阶段 → 三态。认不出的阶段写「不在对局」并保留原值在 `why` 里：不回显成标签，
 * 但排查时得能看见客户端到底说了什么。
 */
export function judgeGameState(phase: string | null | undefined): GameState {
  const value = typeof phase === 'string' ? phase : '';
  const inGame = IN_GAME[value];
  if (inGame) return { kind: 'in-game', label: inGame, why: `客户端阶段 ${value}` };
  const settling = SETTLING[value];
  if (settling) return { kind: 'settling', label: settling, why: `客户端阶段 ${value}` };
  if (value === 'None' || value === '') {
    return { kind: 'idle', label: '不在对局（空闲）', why: '客户端没有活跃对局' };
  }
  return { kind: 'idle', label: '不在对局', why: `客户端阶段 ${value}` };
}

/** 这一拍是不是「刚从局内出来」——推送「对局结束」的判定条件。 */
export function justEnded(previous: GameState | null, next: GameState): boolean {
  return previous?.kind === 'in-game' && next.kind !== 'in-game';
}
