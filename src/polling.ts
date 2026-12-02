/**
 * 轮询节奏：两档 + 退避。
 *
 * 为什么分两档：客户端的 gameflow 只有进了队列才会变。大厅里每 2 秒问一次是白问——赛后的两小时
 * 大厅按 2 秒问是 3600 次请求，按 15 秒问只要 480 次；而局内必须跟手（播报、三选一、事件都在这一拍
 * 里读），所以只有「有东西在变」的时候才用 `pollSeconds`。
 *
 * 为什么退避只给「客户端在跑、但读不到」：客户端没开是常态，一晚上不开也正常。若把它算成失败，
 * 退避会一路涨到上限，人刚打开客户端却要多等一分钟才发现——「省请求」省到了该快的地方。
 * 真正的失败是「进程在，问了却没答」，那才该慢下来。
 *
 * 这一层是纯计算：给阶段、有没有凭据、连错几次，答下一条等多久与一句人话。定时器在 `world.ts`。
 */
import { POLL_SECONDS_MAX, POLL_SECONDS_MIN } from './config.ts';

/**
 * 待机档（大厅 / 没进队列）。下限给到 1 秒：分档是默认值，不是强制——有人愿意大厅也用 1 秒，
 * 那是他的选择，夹子只防 0 与离谱的大数。
 */
export const IDLE_POLL_SECONDS_MIN = 1;
export const IDLE_POLL_SECONDS_MAX = 300;

/** 退避上限。默认 60 秒：一次读不到就停一分钟，日志里仍看得出节奏。 */
export const BACKOFF_SECONDS_MIN = 30;
export const BACKOFF_SECONDS_MAX = 600;

/** 这两档决定「现在该快还是该慢」。 */
export type PollTier = 'active' | 'idle';

export interface PollTiers {
  /** 对局档：局内、选人、结算、匹配中都用它。 */
  activeSeconds: number;
  /** 待机档：大厅里没有活局可看。 */
  idleSeconds: number;
  /** 连续读不到时的封顶间隔。 */
  backoffMaxSeconds: number;
}

export interface PollPlan {
  /** 下一拍等多久（毫秒）。 */
  delayMs: number;
  tier: PollTier;
  /** 已用于退避的连错次数；0 表示正常。 */
  errors: number;
  /** 一句话理由，进 `coach_health` 与设置页，便于对账。 */
  why: string;
}

/**
 * 这几个阶段里没有活局可看。**不在表里的一律按对局档**：客户端将来多一个阶段，宁可多问几次，
 * 也不要因为没登记就慢下来（那会让一整个阶段的播报都迟到）。
 */
const IDLE_PHASES = new Set(['', 'None', 'Lobby']);

/** 对局档的同一道夹子：页面数字框与手改的 `config.json` 都落回 1–30 秒。 */
export function clampActiveSeconds(raw: unknown): number {
  return clamp(raw, POLL_SECONDS_MIN, POLL_SECONDS_MAX, 2);
}

/** 待机档：1–300 秒。手改一个 0 落回 1——它和「对局档」是两个键，不该互相顶替。 */
export function clampIdleSeconds(raw: unknown): number {
  return clamp(raw, IDLE_POLL_SECONDS_MIN, IDLE_POLL_SECONDS_MAX, 15);
}

/** 退避上限：30–600 秒。比待机档小没有意义（那等于没退避），所以下限 30。 */
export function clampBackoffSeconds(raw: unknown): number {
  return clamp(raw, BACKOFF_SECONDS_MIN, BACKOFF_SECONDS_MAX, 60);
}

function clamp(raw: unknown, min: number, max: number, fallback: number): number {
  const value = Number(raw);
  const seconds = Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, seconds));
}

/**
 * 下一拍等多久。
 *
 * @param input.phase 客户端当前阶段；空串或 `None` 都是「没有活局」
 * @param input.clientReady 手里有没有能用的凭据（端口 + 密码）；没有就等于客户端没开
 * @param input.errorStreak 连错几次；由调用方在每次读完之后维护
 */
export function planPoll(input: {
  phase?: string | null;
  clientReady: boolean;
  errorStreak: number;
  tiers: PollTiers;
}): PollPlan {
  const phase = typeof input.phase === 'string' ? input.phase : '';
  const tier: PollTier = input.clientReady && !IDLE_PHASES.has(phase) ? 'active' : 'idle';
  const activeSeconds = clampActiveSeconds(input.tiers.activeSeconds);
  const idleSeconds = clampIdleSeconds(input.tiers.idleSeconds);
  const baseSeconds = tier === 'active' ? activeSeconds : idleSeconds;
  const baseMs = baseSeconds * 1000;
  // 上限不能低于基础间隔，否则「退避」会把等待**缩短**。
  const capSeconds = Math.max(baseSeconds, clampBackoffSeconds(input.tiers.backoffMaxSeconds));
  const errors = Math.max(0, Math.floor(Number(input.errorStreak) || 0));
  const label =
    errors > 0 && input.clientReady
      ? '客户端在跑'
      : tier === 'active'
        ? '对局中'
        : input.clientReady
          ? '待机'
          : '客户端没开';
  if (errors === 0) {
    return { delayMs: baseMs, tier, errors, why: `${label}，每 ${baseSeconds} 秒问一次` };
  }
  // 2 的幂到 6 次为止：再往后 64 倍早就顶到上限，继续算只是溢出的台阶。
  const grown = baseMs * 2 ** Math.min(errors, 6);
  const delayMs = Math.min(capSeconds * 1000, Math.max(baseMs, grown));
  const delaySeconds = Math.round(delayMs / 1000);
  const capped = delaySeconds >= capSeconds ? '，已到上限' : '';
  return {
    delayMs,
    tier,
    errors,
    why: `${label}，连续 ${errors} 次读不到：退避到每 ${delaySeconds} 秒（上限 ${capSeconds} 秒${capped}）`,
  };
}
