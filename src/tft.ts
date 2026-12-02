/**
 * 云顶阵容的展示层：把 metatft 的 cluster 变成「谁、什么羁绊、平均第几」。
 *
 * 三条口径：
 *   - 只做赛前：这段文本回答「现在主流阵容是什么」，不跟着棋盘变。TFT 政策允许静态赛前推荐
 *     全程可见，禁止的是按局内操作实时调整。
 *   - 强化只给档位（S/A/B），不给胜率：TFT 政策禁止展示 Legend / Legend-based Augments 的胜率。
 *   - 认不出的 id 写「资料表未收录」，不拿相近名字猜。
 */
import { percent, sourceLine } from './format.ts';
import type { QueueKind } from './modes.ts';
import { ALL_RANKS, type MetatftCatalog, type TftCompStat } from './sources/metatft.ts';
import type { TftStaticBook } from './sources/tft-static.ts';

/** `DA_18_Defender_3` → `守卫 3`。名字查不到就退回 apiName 本身。 */
export function traitText(apiName: string, book: TftStaticBook | null): string {
  const count = /_(\d+)$/.exec(apiName)?.[1] ?? '';
  const name = book?.trait(apiName) ?? null;
  if (!name) return count ? `${apiName}（资料表未收录）` : `${apiName}（资料表未收录）`;
  return count ? `${name} ${count}` : name;
}

/** `DA_18_Cassiopeia` → `卡西奥佩娅（3 费）`。 */
export function unitText(apiName: string, book: TftStaticBook | null): string {
  const unit = book?.unit(apiName) ?? null;
  if (!unit) return `${apiName}（资料表未收录）`;
  return unit.cost === null ? unit.name || apiName : `${unit.name}（${unit.cost} 费）`;
}

/**
 * 头像 id → 英雄资源别名，用来在**不联网**的情况下把 `DA_` id 换成中文名。
 *
 * 云顶的弈子就是英雄，客户端自带的 `champion-summary.json` 里已经有中文名；而 CommunityDragon
 * 那份静态资料（24MB）在没开过阵容榜时是空的，局末一页于是只能印 `DA_18_Lillia（资料表未收录）`。
 * 这条退路不发一个请求，代价是认不出非英雄单位（`DA_Sentinel18`、羁绊 id）——那些仍然说未收录。
 *
 *   `DA_18_Cassiopeia`   → `Cassiopeia`
 *   `DA_Fiddlesticks18`  → `Fiddlesticks`
 *   `DA_18_GnarSmall`    → `GnarSmall`（英雄表里没有，自然会落到「未收录」）
 */
export function unitAlias(apiName: string): string {
  return apiName.replace(/^DA_/, '').replace(/^\d+_/, '').replace(/\d{2}$/, '');
}

/** 段位参数 → 给人看的一句话。列表是从高到低写的，所以「及以上」取最后那个。 */
export function rankText(ranks: string): string {
  if (ranks === ALL_RANKS) return '全部段位';
  const parts = ranks
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const lowest = parts[parts.length - 1];
  return lowest ? `${lowest} 及以上` : '段位未给';
}

/** 队列号 → 档名。只区分排位与普通，其余原样说。 */
export function tftQueueText(queueId: number, kind: QueueKind): string {
  if (kind === 'tft-ranked') return '云顶排位';
  if (kind === 'tft-normal') return '云顶普通';
  return queueId === 1100 ? '云顶排位' : queueId === 1090 ? '云顶普通' : `云顶（队列 ${queueId}）`;
}

function compBlock(index: number, comp: TftCompStat, book: TftStaticBook | null): string[] {
  const lines = [
    `${index + 1}. 平均第 ${comp.avgPlace.toFixed(2)} 名｜前四 ${percent(comp.top4)}｜吃鸡 ${percent(comp.win)}｜${comp.games} 局`,
  ];
  if (comp.units.length > 0) lines.push(`   弈子：${comp.units.map((unit) => unitText(unit, book)).join('、')}`);
  if (comp.traits.length > 0) lines.push(`   羁绊：${comp.traits.map((trait) => traitText(trait, book)).join('、')}`);
  if (comp.augments.length > 0) {
    // 只给档位：胜率是 TFT 政策明确禁止展示的，档位不是。
    const top = comp.augments.slice(0, 5).map((augment) => `${augment.tier || '?'} ${augmentName(augment.id)}`);
    lines.push(`   强化档位：${top.join('、')}`);
  }
  return lines;
}

/** 强化 id 是 apiName（`DA_BoxingLessons`），静态资料里没有强化表，只把前缀去掉。 */
function augmentName(id: string): string {
  return id.replace(/^DA_/, '');
}

export interface TftViewInput {
  catalog: MetatftCatalog;
  book: TftStaticBook | null;
  queueKind: QueueKind;
  days: number;
  ranks: string;
  limit?: number;
}

/** 阵容榜正文：前 N 套 + 数据说明 + 来源。没有数据时说清楚为什么。 */
export function tftCompLines(input: TftViewInput): string[] {
  const { catalog, book } = input;
  const head = [
    `云顶阵容（${tftQueueText(catalog.queueId, input.queueKind)}，Set ${catalog.setNumber ?? '?'}，近 ${input.days} 天，${rankText(
      input.ranks,
    )}）`,
  ];

  if (catalog.comps.length === 0) {
    head.push('');
    head.push(`这一轮没有可给的阵容：${catalog.note}`);
    if (book) head.push(`资料表：${book.note}`);
    return head;
  }

  const limit = Math.min(10, Math.max(1, input.limit ?? 5));
  const lines = [...head, ''];
  for (const [index, comp] of catalog.comps.slice(0, limit).entries()) {
    lines.push(...compBlock(index, comp, book));
  }
  lines.push('');
  lines.push('说明：平均名次与两个比率由 metatft 的名次分布算出；强化只有档位，没有胜率（TFT 政策禁止展示）。');
  lines.push(`数据：${catalog.note}`);
  if (book) lines.push(`资料表：${book.note}`);
  else lines.push('资料表：没取到，弈子与羁绊只能给 apiName');
  lines.push(sourceLine(catalog.sources));
  return lines;
}

/** LCU `/lol-ranked/v1/current-ranked-stats` → 云顶段位。字段缺一条就返回 null，不猜。 */
export function parseTftRank(raw: unknown): { tier: string; division: string; leaguePoints: number | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const queueMap = (raw as Record<string, unknown>).queueMap;
  if (!queueMap || typeof queueMap !== 'object') return null;
  const tft = (queueMap as Record<string, unknown>).RANKED_TFT;
  if (!tft || typeof tft !== 'object') return null;
  const row = tft as Record<string, unknown>;
  const tier = typeof row.tier === 'string' ? row.tier : '';
  if (!tier || tier.toUpperCase() === 'NONE' || tier.toUpperCase() === 'UNRANKED') return null;
  return {
    tier,
    division: typeof row.division === 'string' ? row.division : '',
    leaguePoints: typeof row.leaguePoints === 'number' ? row.leaguePoints : null,
  };
}
