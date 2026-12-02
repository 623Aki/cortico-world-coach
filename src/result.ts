/**
 * 一局的胜负（任务清单 `R4.1` / `R4.2` 的最小面）。
 *
 * 两条来源，按「快、准、稳」的顺序取：
 *   1. LCD `eventdata` 的 `GameEnd.Result`——**局内最后一拍就能拿到**，但对局进程一退，2999 就关，
 *      所以读到就要立刻冻在内存里；
 *   2. LCU `/lol-end-of-game/v1/eog-stats-block`——结算面板，稳定但慢一拍。
 *
 * 这里只做解析，不读网络、不认识 World。**拿不到就是 `unknown`，不猜**：猜错一次，整局的复盘都是错的。
 */

export type MatchOutcome = 'win' | 'loss' | 'unknown';

export interface MatchResult {
  outcome: MatchOutcome;
  /** 对局时长（秒）。客户端没给就是 null，不当成 0。 */
  durationSec: number | null;
  /** 这条结论从哪来：局内事件 `lcd` / 结算面板 `eog`。 */
  source: 'lcd' | 'eog';
  /** 客户端原值（`Win` / `Lose` / `Fail`），排查时看它。 */
  raw: string;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** `Win` / `Lose` / `Fail`（面板的写法）→ 三态。认不出就是 unknown。 */
export function outcomeOf(raw: string): MatchOutcome {
  const value = raw.trim().toLowerCase();
  if (value === 'win' || value === 'victory') return 'win';
  if (value === 'lose' || value === 'loss' || value === 'fail' || value === 'defeat') return 'loss';
  return 'unknown';
}

/** 说出口的写法：带结论，不带头。 */
export function outcomeLabel(outcome: MatchOutcome): string {
  if (outcome === 'win') return '这一局赢了';
  if (outcome === 'loss') return '这一局输了';
  return '客户端没给胜负';
}

/**
 * 一行汇总的写法：`赢了（26:14）`。
 *
 * 与 `outcomeLabel` 分开是因为位置不同：那句话用在 `coach.gameover` 的正文里（「对局结束：…｜
 * 这一局赢了」），而这一句前面已经站着「上一局」——再套一层「这一局」会自相矛盾。
 * `unknown` 返回空串，让调用方自己说清卡在哪一条来源上，不印一句「客户端没给胜负」占位。
 */
export function outcomeBrief(result: MatchResult): string {
  if (result.outcome === 'unknown') return '';
  const word = result.outcome === 'win' ? '赢了' : '输了';
  const duration = durationText(result.durationSec);
  return duration ? `${word}（${duration}）` : word;
}

/**
 * 从事件列表里捞出 `GameEnd.Result`。
 *
 * `eventdata` 是累积的，所以最后一条 `GameEnd` 就是这一局的结果；`GameTime` 同时给了一个
 * 可信的时长（`allgamedata.gameTime` 在国服局内常常缺）。
 */
export function gameEndOf(events: readonly { type: string; at: number; detail?: { result?: string } }[]): MatchResult | null {
  let last: { type: string; at: number; detail?: { result?: string } } | null = null;
  for (const event of events) if (event.type === 'GameEnd') last = event;
  if (!last) return null;
  const raw = last.detail?.result ?? '';
  return {
    outcome: outcomeOf(raw),
    durationSec: Number.isFinite(last.at) && last.at > 0 ? Math.round(last.at) : null,
    source: 'lcd',
    raw,
  };
}

/**
 * `/lol-end-of-game/v1/eog-stats-block` → 胜负。
 *
 * 队伍用**自己那一行**定位（按召唤师名在内存里对，原串不出函数）：面板的 `teamId` 是 100 / 200，
 * 而「哪个是我」只有参与者行里的名字说得清。对不上就返回 null，不按「第一队」猜。
 * 时长字段叫 `gameLength`，单位毫秒。
 */
export function parseEogBlock(raw: unknown, meName: string): MatchResult | null {
  const root = obj(raw);
  if (Object.keys(root).length === 0) return null;
  const key = meName.split('#')[0].trim().toLowerCase();
  if (!key) return null;

  const players = Array.isArray(root.participants)
    ? root.participants
    : Array.isArray(root.players)
      ? root.players
      : [];
  let teamId: number | null = null;
  for (const item of players) {
    const row = obj(item);
    const name = str(row.summonerName) || str(row.riotId) || str(row.riotIdGameName);
    if (!name) continue;
    if (name.split('#')[0].trim().toLowerCase() !== key) continue;
    teamId = num(row.teamId);
    break;
  }
  if (teamId === null) return null;

  const teams = Array.isArray(root.teams) ? root.teams : [];
  for (const item of teams) {
    const team = obj(item);
    if (num(team.teamId) !== teamId) continue;
    const rawWin = str(team.win);
    // 两种写法都见过：字符串 `Win` / `Fail`，以及布尔 `isWinningTeam`。
    const outcome = rawWin ? outcomeOf(rawWin) : team.isWinningTeam === true ? 'win' : team.isWinningTeam === false ? 'loss' : 'unknown';
    const lengthMs = num(root.gameLength);
    return {
      outcome,
      durationSec: lengthMs !== null && lengthMs > 0 ? Math.round(lengthMs / 1000) : null,
      source: 'eog',
      raw: rawWin || String(team.isWinningTeam ?? ''),
    };
  }
  return null;
}

/** `26:14` 的写法，时长缺失时不补 0。 */
export function durationText(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '';
  const whole = Math.round(seconds);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ── 赛后一页（`SH7` / `SR6`） ─────────────────────────────────────────────
//
// 四段：结果 / 我 / 双方 / 一句。数据全部来自同一份结算面板（`eog-stats-block`），
// 拿不到就写「结算面板没给」，不拿 LCD 的局内数值补——那一份在结算时已经随 2999 一起关了。
//
// 伤害占比与伤转的口径移植自 `cortico-world-lol/src/eogDamage.ts`：
//   - 伤害占比 = 本人 `totalDamageDealtToChampions` ÷ **本队全部成员**同一字段之和；
//   - 伤转 = 本人 `totalDamageDealtToChampions` ÷ 本人 `goldEarned`。
// 任一侧缺失、非有限数、负数，或分母是 0，一律 `null` 并写清卡在哪一项；**残缺分母不参与计算**
// （只把给得出数值的几个人加起来会让占比系统性虚高）。`0` 与 `null` 的区别是业务意义，不是笔误。

/** 一项比值算不出来时的原因。 */
export type DamageGap =
  | 'panel-not-readable'
  | 'self-row-not-found'
  | 'damage-not-provided'
  | 'gold-not-provided'
  | 'gold-zero'
  | 'team-rows-not-found'
  | 'team-damage-incomplete'
  | 'team-damage-zero';

/** 原因码给页面用的说法：只说面板没给哪一项，不带评价，也不带玩家标识。 */
export const DAMAGE_GAP_WORD: Readonly<Record<DamageGap, string>> = {
  'panel-not-readable': '结算面板读不出',
  'self-row-not-found': '名单里认不出本人',
  'damage-not-provided': '面板没给本人对英雄伤害',
  'gold-not-provided': '面板没给本人经济',
  'gold-zero': '本人经济是 0',
  'team-rows-not-found': '本队名单读不出',
  'team-damage-incomplete': '本队有成员没给对英雄伤害',
  'team-damage-zero': '本队对英雄伤害之和是 0',
};

export interface DamageReview {
  damageToChampions: number | null;
  goldEarned: number | null;
  teamDamageToChampions: number | null;
  teamPlayerCount: number;
  /** 占本队对英雄伤害之和的百分比，1 位小数；算不出为 null。 */
  damageSharePct: number | null;
  /** 对英雄伤害 ÷ 自身经济，2 位小数；算不出为 null。 */
  damagePerGold: number | null;
  shareGap: DamageGap | null;
  perGoldGap: DamageGap | null;
}

/** 我自己那一行。缺字段就是 null，不补 0。 */
export interface ResultSelf {
  champion: string;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  cs: number | null;
  gold: number | null;
  damageToChampions: number | null;
}

/** 一队的资源与总击杀。塔 / 龙 / 大龙面板常常不给，给不出就是 null。 */
export interface ResultTeam {
  kills: number | null;
  towers: number | null;
  dragons: number | null;
  barons: number | null;
}

export interface ResultSummary {
  result: MatchResult;
  /** 结算面板读到了没有。`false` 时只有胜负与时长，其余段要说明缺什么。 */
  panel: boolean;
  me: ResultSelf | null;
  ours: ResultTeam | null;
  theirs: ResultTeam | null;
  damage: DamageReview;
  /** 面板没读到 / 认不出本人时的原因；读全了是空串。 */
  note: string;
}

const DAMAGE_KEYS: readonly string[] = ['totalDamageDealtToChampions', 'TOTAL_DAMAGE_DEALT_TO_CHAMPIONS'];
const GOLD_KEYS: readonly string[] = ['goldEarned', 'GOLD_EARNED'];
const NAME_KEYS: readonly string[] = ['summonerName', 'riotId', 'riotIdGameName', 'name'];

function row(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 数组或按序号建的对象都展成行；不是对象的一律丢掉。 */
function rows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.map(row).filter((item): item is Record<string, unknown> => item !== null);
  const rec = row(value);
  if (!rec) return [];
  return Object.values(rec).map(row).filter((item): item is Record<string, unknown> => item !== null);
}

function pick(rec: Record<string, unknown> | null, keys: readonly string[]): unknown {
  if (!rec) return undefined;
  for (const key of keys) {
    if (rec[key] !== undefined) return rec[key];
  }
  return undefined;
}

/** 面板的数值可能在 `stats` 里，也可能平铺在参与者行上；两处都认。 */
function numberAt(rec: Record<string, unknown> | null, keys: readonly string[]): number | null {
  if (!rec) return null;
  const stats = row(rec.stats);
  for (const holder of [stats, rec]) {
    const value = pick(holder, keys);
    if (value === undefined) continue;
    const asNum = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(asNum) || asNum < 0) return null;
    return asNum;
  }
  return null;
}

/** 名字只在这里读出来做比较，原串不离开函数。 */
function nameKey(value: unknown): string {
  return typeof value === 'string' ? value.split('#')[0].trim().toLowerCase() : '';
}

function isSelf(item: Record<string, unknown>, meName: string): boolean {
  const key = nameKey(meName);
  if (!key) return false;
  return nameKey(pick(item, NAME_KEYS)) === key;
}

function championOf(item: Record<string, unknown>): string {
  const name = pick(item, ['championName', 'champion']);
  return typeof name === 'string' ? name : '';
}

/** 面板的队伍行：`teams[]`，每队的名单在 `playerList` / `players` 里。 */
function teamRows(panel: Record<string, unknown>): Array<{ row: Record<string, unknown>; players: Array<Record<string, unknown>> }> {
  return rows(panel.teams)
    .map((team) => ({ row: team, players: rows(pick(team, ['playerList', 'players'])) }))
    .filter((team) => team.players.length > 0 || Object.keys(team.row).length > 0);
}

function participants(panel: Record<string, unknown>): Array<Record<string, unknown>> {
  const top = rows(pick(panel, ['participants', 'playerList']));
  return top.length > 0 ? top : teamRows(panel).flatMap((team) => team.players);
}

/**
 * 找到本人那一行与所属队伍。
 *
 * 面板有两种形态：名单挂在 `teams[].playerList` 里，或平铺在顶层 `participants` 里（队伍行只有
 * `win` / 塔龙数）。后者不能只认本人：不知道哪一队是我，胜负与双方资源都无从谈起，所以按本人的
 * `teamId` 回查队伍行；队伍行没有名单时，用顶层名单里同队的人补上——伤害占比的分母就在这里。
 */
function locate(panel: Record<string, unknown>, meName: string): {
  me: Record<string, unknown> | null;
  team: { row: Record<string, unknown>; players: Array<Record<string, unknown>> } | null;
} {
  const teams = teamRows(panel);
  for (const team of teams) {
    const me = team.players.find((item) => isSelf(item, meName));
    if (me) return { me, team };
  }
  const all = participants(panel);
  const me = all.find((item) => isSelf(item, meName)) ?? null;
  if (!me) return { me: null, team: null };
  const teamIdOf = (item: Record<string, unknown>): number | null => numberAt(item, ['teamId', 'team']);
  const myTeamId = teamIdOf(me);
  if (myTeamId !== null) {
    const team = teams.find((item) => teamIdOf(item.row) === myTeamId) ?? null;
    if (team) {
      if (team.players.length === 0) {
        team.players = all.filter((item) => teamIdOf(item) === myTeamId);
      }
      return { me, team };
    }
  }
  return { me, team: null };
}

/** 一队的塔 / 龙 / 大龙：面板给了才说，缺一项就是 null（不按对手补）。 */
function teamOf(team: { row: Record<string, unknown>; players: Array<Record<string, unknown>> } | null): ResultTeam | null {
  if (!team) return null;
  const fromRow = (keys: readonly string[]): number | null => numberAt(team.row, keys);
  // 总击杀优先取队伍行；没有就把每个成员的击杀加起来（有人没给就整项 null）。
  let kills = fromRow(['kills', 'championsKilled', 'totalKills']);
  if (kills === null && team.players.length > 0) {
    let sum = 0;
    for (const player of team.players) {
      const value = numberAt(player, ['kills']);
      if (value === null) {
        sum = Number.NaN;
        break;
      }
      sum += value;
    }
    kills = Number.isFinite(sum) ? sum : null;
  }
  return {
    kills,
    towers: fromRow(['towerKills', 'turrets', 'turretsKilled']),
    dragons: fromRow(['dragonKills', 'dragons']),
    barons: fromRow(['baronKills', 'barons']),
  };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function teamDamage(players: Array<Record<string, unknown>>): number | null {
  if (players.length === 0) return null;
  let total = 0;
  for (const player of players) {
    const value = numberAt(player, DAMAGE_KEYS);
    if (value === null) return null;
    total += value;
  }
  return total;
}

/**
 * 结算面板 → 赛后一页需要的那几组数。
 *
 * @param raw `/lol-end-of-game/v1/eog-stats-block` 的应答；读不到时是 null。
 * @param meName 本人召唤师名，只用于认出自己那一行。
 * @param fallback 局内 `GameEnd` 已经读到的胜负：面板缺胜负时沿用它，不覆盖。
 */
export function parseResultSummary(raw: unknown, meName: string, fallback: MatchResult | null): ResultSummary {
  const empty: DamageReview = {
    damageToChampions: null,
    goldEarned: null,
    teamDamageToChampions: null,
    teamPlayerCount: 0,
    damageSharePct: null,
    damagePerGold: null,
    shareGap: 'panel-not-readable',
    perGoldGap: 'panel-not-readable',
  };
  const panel = row(raw);
  if (!panel) {
    return {
      result: fallback ?? { outcome: 'unknown', durationSec: null, source: 'eog', raw: '' },
      panel: false,
      me: null,
      ours: null,
      theirs: null,
      damage: empty,
      note: '结算面板没读到，只有局内的胜负与时长',
    };
  }

  const found = locate(panel, meName);
  const meRow = found.me;
  const damageValue = numberAt(meRow, DAMAGE_KEYS);
  const goldValue = numberAt(meRow, GOLD_KEYS);
  const teamSum = found.team ? teamDamage(found.team.players) : null;
  const teamCount = found.team?.players.length ?? 0;

  let shareGap: DamageGap | null = null;
  if (!meRow) shareGap = 'self-row-not-found';
  else if (damageValue === null) shareGap = 'damage-not-provided';
  else if (!found.team) shareGap = 'team-rows-not-found';
  else if (teamSum === null) shareGap = 'team-damage-incomplete';
  else if (teamSum === 0) shareGap = 'team-damage-zero';

  let perGoldGap: DamageGap | null = null;
  if (!meRow) perGoldGap = 'self-row-not-found';
  else if (damageValue === null) perGoldGap = 'damage-not-provided';
  else if (goldValue === null) perGoldGap = 'gold-not-provided';
  else if (goldValue === 0) perGoldGap = 'gold-zero';

  const damage: DamageReview = {
    damageToChampions: damageValue,
    goldEarned: goldValue,
    teamDamageToChampions: teamSum,
    teamPlayerCount: teamCount,
    damageSharePct: shareGap === null && damageValue !== null && teamSum !== null ? round((damageValue / teamSum) * 100, 1) : null,
    damagePerGold: perGoldGap === null && damageValue !== null && goldValue !== null ? round(damageValue / goldValue, 2) : null,
    shareGap,
    perGoldGap,
  };

  const me: ResultSelf | null = meRow
    ? {
        champion: championOf(meRow),
        kills: numberAt(meRow, ['kills']),
        deaths: numberAt(meRow, ['deaths']),
        assists: numberAt(meRow, ['assists']),
        cs:
          numberAt(meRow, ['minionsKilled']) === null && numberAt(meRow, ['neutralMinionsKilledTotal', 'jungleKills']) === null
            ? null
            : (numberAt(meRow, ['minionsKilled']) ?? 0) + (numberAt(meRow, ['neutralMinionsKilledTotal', 'jungleKills']) ?? 0),
        gold: goldValue,
        damageToChampions: damageValue,
      }
    : null;

  // 我方 / 对方：面板的队伍行没有「哪一队是我」的标记，只能靠找到的那一队。
  const ours = teamOf(found.team);
  let theirs: ResultTeam | null = null;
  if (found.team) {
    const other = teamRows(panel).find((team) => team.row !== found.team!.row) ?? null;
    theirs = teamOf(other);
  }

  // 胜负：面板优先（它是权威），面板认不出才沿用局内 GameEnd。
  // 注意这里不能复用 `parseEogBlock`：它只认顶层 `participants`，而这一份面板把名单挂在
  // `teams[].playerList` 里；能找到 `found.team` 就已经知道「哪一队是我」了。
  const teamRow = found.team?.row ?? null;
  const rawWin = typeof pick(teamRow, ['win']) === 'string' ? String(pick(teamRow, ['win'])) : '';
  const boolWin = pick(teamRow, ['isWinningTeam']);
  const panelOutcome = rawWin
    ? outcomeOf(rawWin)
    : boolWin === true
      ? 'win'
      : boolWin === false
        ? 'loss'
        : 'unknown';
  const lengthMs = numberAt(panel, ['gameLength']);
  const panelResult: MatchResult = {
    outcome: panelOutcome,
    durationSec: lengthMs !== null && lengthMs > 0 ? Math.round(lengthMs / 1000) : null,
    source: 'eog',
    raw: rawWin || String(boolWin ?? ''),
  };
  const result = panelResult.outcome !== 'unknown' ? panelResult : (fallback ?? panelResult);

  return {
    result,
    panel: true,
    me,
    ours,
    theirs,
    damage,
    note: meRow ? '' : '结算面板里认不出本人那一行，只有双方与胜负',
  };
}

function intText(value: number | null): string {
  return value === null ? '' : String(Math.round(value));
}

/** `9/4/7`：三项都给得出才写，缺一项整段不写（不写成 `9/-/7`）。 */
function kdaText(me: ResultSelf): string {
  if (me.kills === null || me.deaths === null || me.assists === null) return '';
  return `${intText(me.kills)}/${intText(me.deaths)}/${intText(me.assists)}`;
}

/** 一队的三个资源数：给得出几项写几项；一项都没有时返回空串。 */
function teamText(team: ResultTeam | null): string {
  if (!team) return '';
  const parts: string[] = [];
  if (team.towers !== null) parts.push(`塔 ${intText(team.towers)}`);
  if (team.dragons !== null) parts.push(`龙 ${intText(team.dragons)}`);
  if (team.barons !== null) parts.push(`大龙 ${intText(team.barons)}`);
  if (team.kills !== null) parts.push(`总击杀 ${intText(team.kills)}`);
  return parts.join('，');
}

/**
 * 四段成句。没有的段不硬凑：认不出本人就只说「结算面板没给这一行」，不拿别人的数据顶。
 *
 * @param summary `parseResultSummary` 的结果。
 * @param highlight 这一局最值得记住的一条 `highlight`（没有就不写第四段）。
 */
export function resultLines(summary: ResultSummary, highlight?: string | null): string[] {
  const lines: string[] = [];
  const spent = durationText(summary.result.durationSec);
  const verdict = summary.result.outcome === 'unknown' ? '客户端没给胜负' : outcomeLabel(summary.result.outcome);
  lines.push(`结果：${verdict}${spent ? `（${spent}）` : ''}`);

  const me = summary.me;
  if (!me) {
    lines.push('我：结算面板没给这一行');
  } else {
    const parts: string[] = [];
    const kda = kdaText(me);
    if (kda) parts.push(kda);
    if (me.cs !== null) parts.push(`补刀 ${intText(me.cs)}`);
    if (me.gold !== null) parts.push(`经济 ${intText(me.gold)}`);
    if (me.damageToChampions !== null) parts.push(`对英雄伤害 ${intText(me.damageToChampions)}`);
    lines.push(`我：${me.champion ? `${me.champion} ` : ''}${parts.length > 0 ? parts.join('，') : '结算面板没给数据'}`);
  }

  const damage = summary.damage;
  if (damage.damageSharePct !== null || damage.damagePerGold !== null) {
    const share = damage.damageSharePct === null ? `占比：${DAMAGE_GAP_WORD[damage.shareGap ?? 'panel-not-readable']}` : `占比 ${damage.damageSharePct.toFixed(1)}%`;
    const perGold = damage.damagePerGold === null ? `伤转：${DAMAGE_GAP_WORD[damage.perGoldGap ?? 'panel-not-readable']}` : `伤转 ${damage.damagePerGold.toFixed(2)}`;
    lines.push(`${share}，${perGold}`);
  } else if (summary.panel && damage.shareGap !== 'panel-not-readable') {
    // 两项都算不出时把原因写出来；面板整个没读到时已经在第一段说过了。
    lines.push(`占比：${DAMAGE_GAP_WORD[damage.shareGap ?? 'panel-not-readable']}；伤转：${DAMAGE_GAP_WORD[damage.perGoldGap ?? 'panel-not-readable']}`);
  }

  const ours = teamText(summary.ours);
  const theirs = teamText(summary.theirs);
  if (ours || theirs) {
    lines.push(`双方：己方 ${ours || '面板没给'}；对方 ${theirs || '面板没给'}`);
  } else {
    lines.push('双方：结算面板没给塔、龙与总击杀');
  }

  if (highlight) lines.push(`一句：${highlight}`);
  return lines;
}

