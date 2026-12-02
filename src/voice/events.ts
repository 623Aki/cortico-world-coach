/**
 * 局内事件的共用读法（峡谷与乱斗都用，云顶不接 LCD）。
 *
 * 为什么单独一层：`eventdata` 给的是**客户端口径的原始事实**——秒数、召唤师名、
 * `Turret_T1_C_02_A` 这种内部名。两条线对「怎么说」完全不同（峡谷两行、乱斗一行），
 * 但「怎么读」必须是同一份：连杀窗口、分边规则、塔的层级，各写一遍就会有一边读错。
 *
 * 这里只有纯函数：不读时钟、不进网络、不认识 World。
 */
import type { LiveEvent } from '../lcd.ts';

/** 局内时刻写成 `04:12`，与客户端的观感一致（`clock()` 给的是 `4:12`，这里补零）。 */
export function matchClock(seconds: number): string {
  const whole = Math.floor(seconds);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 连杀口径：两次击杀间隔 ≤10 秒算同一次连杀（客户端口径）。 */
export const STREAK_WINDOW_SEC = 10;

/**
 * 写进 `Moment.facts` 的字段白名单。
 *
 * 为什么需要白名单：`event.detail` 里的 `killer` / `victim` / `recipient` 是**召唤师名**，
 * 只在内存里比对用；项目规则是「召唤师名不进输出」，而 `facts` 会随事件推给模型和页面。
 * 展开整个 `detail` 等于把 ID 一起推出去——这条 bug 在峡谷与乱斗两条线上都会犯。
 */
export function safeFacts(event: LiveEvent): Record<string, unknown> {
  const out: Record<string, unknown> = { event: event.type, at: event.at };
  const detail = event.detail;
  if (!detail) return out;
  if (detail.killStreak !== undefined) out.killStreak = detail.killStreak;
  if (detail.acingTeam) out.acingTeam = detail.acingTeam;
  if (detail.turret) out.turret = detail.turret;
  if (detail.inhib) out.inhib = detail.inhib;
  if (detail.dragonType) out.dragonType = detail.dragonType;
  if (detail.result) out.result = detail.result;
  return out;
}

/** `KillStreak` 的中文名。1 杀不叫「一杀」——那不是一件事。 */
export function killLabel(streak: number): string {
  if (streak >= 5) return '五杀';
  if (streak === 4) return '四杀';
  if (streak === 3) return '三杀';
  return '双杀';
}

/**
 * 这一刀是同一个人的第几杀。
 *
 * 规则（与客户端口径一致）：同一个击杀者的相邻两刀间隔 ≤10 秒算同一串；
 * 中间这个人自己死了就断（先死再杀两个不是三杀）。
 *
 * 为什么从 `ChampionKill` 自己数、不用 `Multikill`：实测那条事件**不带击杀者**
 * （`V8` 2026-11-26），拿它说话就只能说「三杀」，分不出是你、队友还是对面。
 * `ChampionKill` 带 `KillerName` / `VictimName`，归因与连杀一次算清。
 */
export function streakAt(all: readonly LiveEvent[], target: LiveEvent): number {
  const killer = target.detail?.killer ?? '';
  if (!killer) return 0;
  const mine = all.filter(
    (item) => item.type === 'ChampionKill' && (item.detail?.killer ?? '') === killer && item.at <= target.at,
  );
  if (mine.length === 0) return 0;
  let count = 1;
  let prev = target.at;
  for (let i = mine.length - 2; i >= 0; i -= 1) {
    const kill = mine[i];
    if (prev - kill.at > STREAK_WINDOW_SEC) break;
    const died = all.some(
      (item) =>
        item.type === 'ChampionKill' &&
        (item.detail?.victim ?? '') === killer &&
        item.at > kill.at &&
        item.at < prev,
    );
    if (died) break;
    count += 1;
    prev = kill.at;
  }
  return count;
}

/** 这一串连杀后面还有没有同一人的下一刀（≤10 秒）。有就先不说，等一串打完一次报。 */
export function continuedStreak(all: readonly LiveEvent[], target: LiveEvent): boolean {
  const killer = target.detail?.killer ?? '';
  if (!killer) return false;
  return all.some(
    (item) =>
      item.type === 'ChampionKill' &&
      (item.detail?.killer ?? '') === killer &&
      item.at > target.at &&
      item.at - target.at <= STREAK_WINDOW_SEC,
  );
}

/**
 * 客户端内部名 → 哪一边。`Turret_T1_C_05_A` / `Barracks_T2_L1` 共用一套前缀：
 * `T1` 是 ORDER，`T2` 是 CHAOS。读不到前缀或读不到我方阵营时返回 `none`，不猜。
 */
export function objectSide(name: string, localTeam: string): 'ours' | 'theirs' | 'none' {
  const m = /_T([12])_/i.exec(name);
  if (!m || !localTeam) return 'none';
  const team = m[1] === '1' ? 'ORDER' : 'CHAOS';
  return team === localTeam ? 'ours' : 'theirs';
}

/**
 * 塔的层级。峡谷认四级（一塔 / 二塔 / 高地塔 / 门牙塔），大乱斗只认前两级——
 * 它没有兵营与门牙，把 `_03_` 说成「高地塔」就是错。`highGround: false` 时一律说「塔」。
 */
export function turretTier(turret: string, opts: { highGround?: boolean } = {}): string {
  const m = /_(\d{2})(?:_|$)/.exec(turret);
  if (!m) return '塔';
  if (m[1] === '01') return '一塔';
  if (m[1] === '02') return '二塔';
  if (opts.highGround !== true) return '塔';
  if (m[1] === '03') return '高地塔';
  if (m[1] === '04') return '门牙塔';
  return '塔';
}
