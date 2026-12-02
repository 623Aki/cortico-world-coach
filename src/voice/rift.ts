/**
 * 峡谷（`rift`：420 / 440 / 400）的说话规则（设计文档 §4.3–§4.5、`SR3`/`SR4`）。
 *
 * 为什么这一条线要单独一个文件：
 *   1. 节拍是分钟级，句子可以两行；但**载入与对线前十分钟几乎不该开口**；
 *   2. 峡谷才有野区与兵营：一血 / 多杀 / 团灭 / 龙 / 先锋 / 塔 / 兵营 / 大龙；
 *   3. 口吻是教练：陈述 + 最多一句判断，**不给路线、不催、不评价操作**。
 *
 * 这里只有纯函数：不进网络、不读时钟、不认识 World。句子与事实分开返回（`Moment` 的形状）。
 * 缺字段就不说：没有 `KillerName` 不猜是谁拿的，没有 `DragonType` 只叫「小龙」。
 */
import { dragonTypeLabel, type LiveEvent } from '../lcd.ts';
import { championOf, sideOf, type RosterEntry } from '../live-roster.ts';
import { continuedStreak, killLabel, matchClock, objectSide, safeFacts, streakAt, turretTier } from './events.ts';
import { momentId, type Moment } from './moment.ts';

/** 局内播报要用到的现场事实。阵营读不到就空串——那时不猜谁推的塔、谁拿的龙。 */
export interface RiftLiveContext {
  /** 我方阵营 `ORDER` / `CHAOS`。空串表示没读到，归因会退到「未识别」。 */
  localTeam: string;
  /** 自己的召唤师名。只在内存里比对，不进任何输出。 */
  meName?: string;
  /** `playerlist` 折出来的名单。空数组表示没读到，归因退到「未识别」。 */
  roster?: readonly RosterEntry[];
  /** 这一局到此刻为止的**全部**事件（`eventdata` 本来就是累积的）。 */
  all?: readonly LiveEvent[];
}

/**
 * 前十分钟的静默窗口（`SR3` 的硬约束）：只允许一血、3 杀以上、首龙、首塔。
 *
 * 为什么是 600 秒：对线期的注意力在补刀与换血，任何长句都是干扰。这条不是「建议少说」，
 * 是把其余事件**直接丢掉**——过了闸门再挡，预算已经被占了。
 */
export const RIFT_QUIET_SEC = 600;

/**
 * 新到的局内事件 → 这一拍要说的话（`SR3`）。
 *
 * 只认七类：一血、多杀、团灭、龙、先锋、塔、兵营。大龙单独给一句（`SR4` 的语气不同：
 * 被拿了大龙是 `encourage`，不是战报）。
 *
 * 四条硬约束：
 *   1. 只陈述已发生的事件 + 最多一句情绪，不出现指挥词；
 *   2. 前十分钟只放行一血 / 3 杀以上 / 首龙 / 首塔，其余事件连 Moment 都不生成；
 *   3. 缺字段就不说——`KillerName` 没给不猜是谁，`DragonType` 没给只叫「小龙」；
 *   4. 归因不到人时说「三杀」而不说「你三杀」，绝不把别人的高光算到自己头上。
 */
export function riftLiveMoments(fresh: readonly LiveEvent[], ctx: RiftLiveContext): Moment[] {
  const all = ctx.all ?? fresh;
  const roster = ctx.roster ?? [];
  const out: Moment[] = [];
  for (const event of fresh) {
    const moment = oneMoment(event, all, ctx, roster);
    if (moment) out.push(moment);
  }
  return out;
}

function oneMoment(
  event: LiveEvent,
  all: readonly LiveEvent[],
  ctx: RiftLiveContext,
  roster: readonly RosterEntry[],
): Moment | null {
  const at = matchClock(event.at);
  const facts: Record<string, unknown> = safeFacts(event);
  const early = event.at < RIFT_QUIET_SEC;

  if (event.type === 'ChampionKill') {
    // 自己阵亡：唯一「主语一定是自己」的一类事件。前十分钟照旧闭嘴（`SR3` 的静默窗口只放
    // 一血 / 3 杀以上 / 首龙 / 首塔），对线期每次被单杀都说一句就是干扰。
    const victim = event.detail?.victim ?? '';
    if (ctx.meName && victim && victim === ctx.meName) {
      if (early) return null;
      const killer = event.detail?.killer ?? '';
      const killerSide = killer ? sideOf(roster, killer, ctx.localTeam, ctx.meName ?? '') : 'unknown';
      const champion = killer ? championOf(roster, killer) : '';
      facts.death = true;
      if (killerSide === 'theirs') {
        return build(event, 'note', 2, 'theirs', `你被对面的${champion || '一位'}击杀（${at}）。`, facts, at);
      }
      return build(event, 'note', 2, 'none', `你阵亡了（${at}）。`, facts, at);
    }
    const killer = event.detail?.killer ?? '';
    if (!killer) return null;
    // 一血从第一条 `ChampionKill` 推出来：`FirstBlood` 事件不带击杀者，拿它说就只能说「一血」，
    // 分不出是谁拿的。`ChampionKill` 带 `KillerName`，一血与多杀一次算清。
    const firstBlood = !all.some((item) => item.type === 'ChampionKill' && item.at < event.at);
    const streak = firstBlood ? 1 : streakAt(all, event);
    if (!firstBlood && streak < 2) return null;
    // 同一拍里后面还有一刀（≤10 秒）就先不说：等这一串打完，一次说「四杀 / 五杀」。
    if (continuedStreak(all, event)) return null;
    // 前十分钟：一血与 3 杀以上放行，双杀丢掉。
    if (early && !firstBlood && streak < 3) return null;

    const side = sideOf(roster, killer, ctx.localTeam, ctx.meName ?? '');
    const champion = championOf(roster, killer);
    facts.actorSide = side;
    if (champion) facts.champion = champion;

    if (firstBlood) {
      facts.firstBlood = true;
      if (side === 'self') return build(event, 'highlight', 3, 'ours', `一血，你拿的（${at}）。`, facts, at);
      if (side === 'ours') {
        return build(event, 'highlight', 3, 'ours', `己方-${champion || '队友'} 拿了一血（${at}）。`, facts, at);
      }
      if (side === 'theirs') return build(event, 'note', 2, 'theirs', `一血在对面（${at}）。`, facts, at);
      return build(event, 'note', 2, 'none', `一血（${at}）。`, facts, at);
    }

    facts.killStreak = streak;
    const label = killLabel(streak);
    // 档位由连杀数决定：双杀 `note`，3 杀起 `highlight`（设计文档 §4.3）。
    const kind = streak >= 3 ? 'highlight' : 'note';
    const weight = streak >= 3 ? 3 : 2;
    if (side === 'self') {
      const tail = streak >= 3 ? '，漂亮' : '';
      return build(event, kind, weight, 'ours', `${label}${tail}（${at}）。`, facts, at);
    }
    if (side === 'ours') {
      return build(event, kind, weight, 'ours', `己方-${champion || '队友'} ${label}（${at}）。`, facts, at);
    }
    if (side === 'theirs') {
      return build(event, 'note', 2, 'theirs', `对面的${champion || '一位'}${label}（${at}）。`, facts, at);
    }
    return build(event, kind, weight, 'none', `${label}（${at}）。`, facts, at);
  }

  if (event.type === 'Ace') {
    if (early) return null;
    const acing = event.detail?.acingTeam ?? '';
    if (ctx.localTeam && acing === ctx.localTeam) {
      return build(event, 'highlight', 3, 'ours', `团灭对面（${at}）。`, facts, at);
    }
    if (ctx.localTeam && acing) {
      return build(event, 'encourage', 1, 'theirs', `被团灭（${at}），还有机会。`, facts, at);
    }
    // 阵营不明时只说事实，不说「对面」——团灭这个词本身不分敌我。
    return build(event, 'note', 2, 'none', `团灭（${at}）。`, facts, at);
  }

  if (event.type === 'DragonKill') {
    const rawType = event.detail?.dragonType ?? '';
    const firstDragon = !all.some((item) => item.type === 'DragonKill' && item.at < event.at);
    // 前十分钟只放行首龙；第二条以后的对线期小龙丢掉。
    if (early && !firstDragon) return null;
    const elder = rawType === 'Elder';
    const name = elder ? '远古龙' : rawType ? `${dragonTypeLabel(rawType)}龙` : '小龙';
    // 远古龙是后期的事，不能套「第一条小龙」的说法。
    const first = firstDragon && !elder;
    const side = event.detail?.killer ? sideOf(roster, event.detail.killer, ctx.localTeam, ctx.meName ?? '') : 'unknown';
    const kind = elder && (side === 'self' || side === 'ours') ? 'highlight' : 'note';
    const weight = elder ? 3 : 2;
    if (side === 'self' || side === 'ours') {
      const text = first ? `己方第一条小龙，${name}（${at}）。` : `己方拿下${name}（${at}）。`;
      return build(event, kind, weight, 'ours', text, facts, at);
    }
    if (side === 'theirs') {
      const text = first ? `对面拿到第一条小龙，${name}（${at}）。` : `对面拿下${name}（${at}）。`;
      return build(event, 'note', 2, 'theirs', text, facts, at);
    }
    return build(event, 'note', 2, 'none', first ? `第一条小龙，${name}（${at}）。` : `${name}被拿了（${at}）。`, facts, at);
  }

  if (event.type === 'HeraldKill') {
    if (early) return null;
    const side = event.detail?.killer ? sideOf(roster, event.detail.killer, ctx.localTeam, ctx.meName ?? '') : 'unknown';
    if (side === 'self' || side === 'ours') return build(event, 'note', 2, 'ours', `己方拿下峡谷先锋（${at}）。`, facts, at);
    if (side === 'theirs') return build(event, 'note', 2, 'theirs', `对面拿下峡谷先锋（${at}）。`, facts, at);
    return build(event, 'note', 1, 'none', `峡谷先锋被拿了（${at}）。`, facts, at);
  }

  if (event.type === 'BaronKill') {
    const side = event.detail?.killer ? sideOf(roster, event.detail.killer, ctx.localTeam, ctx.meName ?? '') : 'unknown';
    if (side === 'self' || side === 'ours') return build(event, 'highlight', 3, 'ours', `己方拿下大龙（${at}）。`, facts, at);
    if (side === 'theirs') return build(event, 'encourage', 1, 'theirs', `大龙被对面拿了（${at}），还有机会。`, facts, at);
    return build(event, 'note', 2, 'none', `大龙被拿了（${at}）。`, facts, at);
  }

  if (event.type === 'TurretKilled') {
    const turret = event.detail?.turret ?? '';
    const firstTurret = !all.some((item) => item.type === 'TurretKilled' && item.at < event.at);
    // 前十分钟只放行首塔。
    if (early && !firstTurret) return null;
    const side = objectSide(turret, ctx.localTeam);
    const tier = turretTier(turret, { highGround: true });
    const object = tier === '塔' ? '一座塔' : tier;
    if (side === 'ours') return build(event, 'note', 2, 'ours', `己方推掉${object}（${at}）。`, facts, at);
    if (side === 'theirs') return build(event, 'note', 2, 'theirs', `对面推掉${object}（${at}）。`, facts, at);
    return build(event, 'note', 1, 'none', tier === '塔' ? `一座塔掉了（${at}）。` : `${tier}掉了（${at}）。`, facts, at);
  }

  if (event.type === 'InhibKilled') {
    // 兵营不在 0–10 分钟的放行名单里；提前出现也按规则闭嘴。
    if (early) return null;
    const inhib = event.detail?.inhib ?? '';
    const side = objectSide(inhib, ctx.localTeam);
    if (side === 'ours') return build(event, 'highlight', 3, 'ours', `己方推掉一座兵营（${at}）。`, facts, at);
    if (side === 'theirs') return build(event, 'highlight', 3, 'theirs', `对面推掉一座兵营（${at}）。`, facts, at);
    return build(event, 'highlight', 2, 'none', `一座兵营掉了（${at}）。`, facts, at);
  }

  // `FirstBlood` / `Multikill` 刻意不用：前者不带击杀者，后者不带击杀者与分边。
  // `GameEnd` 由 World 的结算链路处理，不在这里说。
  return null;
}

function build(
  event: LiveEvent,
  kind: Moment['kind'],
  weight: Moment['weight'],
  side: Moment['side'],
  text: string,
  facts: Record<string, unknown>,
  at: string,
): Moment {
  return {
    id: momentId({ eventId: event.key, at, kind, subject: event.type }),
    line: 'rift',
    kind,
    weight,
    side,
    text,
    facts,
    at,
  };
}
