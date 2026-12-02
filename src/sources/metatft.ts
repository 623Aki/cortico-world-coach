/**
 * 云顶阵容榜：`api-hc.metatft.com`（metatft 的公开接口）。
 *
 * 三个端点各管一件事，字段口径按实测样本写死在这一层，业务层只认 `TftCompStat`：
 *   comps_stats         → 每个阵容八个名次的分布（用来算平均名次 / 前四率 / 吃鸡率）
 *   comps_data          → 阵容的弈子、羁绊、代表玩家（用来显示「这套是什么」）
 *   comp_augment_tiers  → 阵容适配的强化档位（S/A/B…，**不含胜率**）
 *
 * 边界：
 *   - 只做赛前静态榜单。TFT 政策明确允许「赛前静态推荐全程可见」，但禁止局内按玩家操作实时调整；
 *     所以这个模块不读棋盘、不读商店、不读对手，只回答「现在主流阵容是什么」。
 *   - 强化只给档位，不给胜率：TFT 政策禁止展示 Legends / Legend-based Augments 的胜率。
 *   - 上游改字段时只影响这一层：解析失败就少一个字段，不抛穿到工具层。
 */
import { gunzipSync } from 'node:zlib';
import { request } from 'node:https';
import type { SourceRef } from '../format.ts';
import { assertAllowedUrl } from './allowlist.ts';

export const METATFT_BASE = 'https://api-hc.metatft.com/tft-comps-api';

/** 云顶队列号：1100 排位、1090 普通。 */
export const TFT_QUEUE = { ranked: 1100, normal: 1090 } as const;

/** metatft 的段位参数是从高到低的逗号列表；`ALL_RANKS` 用于「读不到段位」的兜底。 */
export const ALL_RANKS =
  'CHALLENGER,GRANDMASTER,MASTER,DIAMOND,EMERALD,PLATINUM,GOLD,SILVER,BRONZE,IRON';

const TTL_MS = 30 * 60_000;
const MAX_BODY_BYTES = 12 * 1024 * 1024;

/** 一个阵容的强度与构成。字段缺一条就跳过这一条，不补 0。 */
export interface TftCompStat {
  cluster: string;
  /** 平均名次，越小越好。 */
  avgPlace: number;
  /** 0–1。 */
  top4: number;
  /** 0–1，第一名占比。 */
  win: number;
  games: number;
  /** 弈子的 apiName，如 `DA_18_Cassiopeia`。 */
  units: string[];
  /** 羁绊的 apiName 带件数，如 `DA_18_Defender_3`。 */
  traits: string[];
  /** 强化档位：`{ id: 'DA_BoxingLessons', tier: 'S' }`。没有胜率。 */
  augments: Array<{ id: string; tier: string }>;
}

export interface MetatftCatalog {
  /** 数据版本，如 `TFTSet18`。 */
  patch: string;
  /** 从 `TFTSet18` 里取出的数字；认不出就是 null。 */
  setNumber: number | null;
  /** 上游更新时间（ISO）。 */
  updatedAt: string;
  queueId: number;
  /** 按平均名次升序，只留样本量够的。 */
  comps: TftCompStat[];
  note: string;
  sources: readonly SourceRef[];
}

export interface MetatftQuery {
  queueId: number;
  days: number;
  /** metatft 的 `rank` 参数：从高到低的段位列表。 */
  ranks: string;
}

export function statsUrl(query: MetatftQuery): string {
  return `${METATFT_BASE}/comps_stats?queue=${query.queueId}&patch=current&days=${query.days}&rank=${encodeURIComponent(query.ranks)}`;
}

export const DATA_URL = `${METATFT_BASE}/comps_data`;
export const TIERS_URL = `${METATFT_BASE}/comp_augment_tiers`;

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function list(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** `DA_18_Cassiopeia, DA_18_Lillia` → 数组。上游用逗号加空格分隔。 */
export function splitIds(value: unknown): string[] {
  return str(value)
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * `places` 是八个名次的场次分布（第 1 到第 8），第九个位置是总数。
 * 平均名次与两个比率都从这里算，不用上游另外给的 `avg`（两处的样本口径不完全一致）。
 */
export function placesToStat(places: unknown): { avgPlace: number; top4: number; win: number; games: number } | null {
  if (!Array.isArray(places)) return null;
  const buckets = places.slice(0, 8).map((value) => num(value) ?? 0);
  if (buckets.length < 8) return null;
  const total = buckets.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return null;
  const weighted = buckets.reduce((sum, value, index) => sum + value * (index + 1), 0);
  return {
    avgPlace: weighted / total,
    top4: (buckets[0] + buckets[1] + buckets[2] + buckets[3]) / total,
    win: buckets[0] / total,
    games: total,
  };
}

/** `TFTSet18` → 18。认不出返回 null，不猜；`Set 9.5` 这种带小数点的也不猜成 5。 */
export function setNumberFrom(patch: string): number | null {
  const match = /[^\d.](\d+)\s*$/.exec(patch.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** 三个端点的原始答案 → 一份阵容榜。缺哪一段就少哪个字段，不抛错。 */
export function parseComps(stats: unknown, data: unknown, tiers: unknown): Omit<MetatftCatalog, 'note' | 'sources'> {
  const statsRoot = obj(stats);
  const dataRoot = obj(data);
  const dataResults = obj(dataRoot.results);
  const details = obj(obj(dataResults.data).cluster_details);
  const gamesByCluster = obj(dataResults.games);
  const tiersRoot = obj(obj(tiers).results);

  const patch = str(dataResults.tft_set) || str(obj(dataResults.data).tft_set);
  const updatedMs = num(dataRoot.updated);
  const updatedAt = updatedMs !== null ? new Date(updatedMs).toISOString() : '';
  const queueId = num(dataRoot.queue_id) ?? 0;

  const comps: TftCompStat[] = [];
  const rows = Array.isArray(statsRoot.results) ? statsRoot.results : [];
  for (const row of rows) {
    const item = obj(row);
    const cluster = str(item.cluster);
    // 第一条是「全部阵容」的合计（cluster 为空），不是某套阵容。
    if (!cluster) continue;
    const stat = placesToStat(item.places);
    if (!stat) continue;
    const detail = obj(details[cluster]);
    const tierRows = Array.isArray(obj(tiersRoot[cluster]).augments) ? (obj(tiersRoot[cluster]).augments as unknown[]) : [];
    const augments = tierRows
      .map((entry) => {
        const aug = obj(entry);
        const id = str(aug.id);
        return id ? { id, tier: str(aug.tier) } : null;
      })
      .filter((entry): entry is { id: string; tier: string } => entry !== null);

    // 上游另外给的 avg 与本地算的口径不同；只在本地算不出来时用它兜底（这里已经算出来了，不用）。
    void gamesByCluster;
    comps.push({
      cluster,
      ...stat,
      units: splitIds(detail.units_string),
      traits: splitIds(detail.traits_string),
      augments,
    });
  }

  comps.sort((a, b) => a.avgPlace - b.avgPlace || b.games - a.games);
  return { patch, setNumber: setNumberFrom(patch), updatedAt, queueId, comps };
}

function fetchJson(url: string, timeoutMs = 15_000): Promise<unknown> {
  assertAllowedUrl(url);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'cortico-world-coach',
          Accept: 'application/json',
          'Accept-Encoding': 'gzip',
          // metatft 的接口对来源敏感：不带这两个头会 403。
          Origin: 'https://www.metatft.com',
          Referer: 'https://www.metatft.com/',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy(new Error(`${new URL(url).pathname} 超过 ${MAX_BODY_BYTES / 1024 / 1024}MB，已放弃`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 400) {
            reject(new Error(`${new URL(url).pathname} 应答 ${status}`));
            return;
          }
          try {
            const raw = Buffer.concat(chunks);
            const body = res.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
            resolve(JSON.parse(body.toString('utf8')));
          } catch {
            reject(new Error(`${new URL(url).pathname} 不是 JSON`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${new URL(url).pathname} 超时`)));
    req.on('error', reject);
    req.end();
  });
}

/** 样本量下限：太少的阵容不进榜，免得「三局全吃鸡」被当成 T0。 */
export const MIN_GAMES = 200;

export class MetatftSource {
  private cache: MetatftCatalog | null = null;
  private at = 0;
  private retryAt = 0;
  private failures: string[] = [];

  constructor(
    private readonly options: {
      fetchJson?(url: string): Promise<unknown>;
      now?(): number;
      ttlMs?: number;
    } = {},
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async fetch<T>(url: string): Promise<T> {
    const get = this.options.fetchJson ?? fetchJson;
    return (await get(url)) as T;
  }

  /** 三个端点并行取。任何一个失败都只是少一段数据，不影响其余两段。 */
  async load(query: MetatftQuery): Promise<MetatftCatalog> {
    const key = `${query.queueId}:${query.days}:${query.ranks}`;
    if (this.cache && this.cacheKey === key && this.now - this.at < (this.options.ttlMs ?? TTL_MS)) return this.cache;
    if (this.now < this.retryAt) return this.cache ?? this.empty(query, '上一轮失败，稍后再试');

    const settle = async <T>(url: string, label: string): Promise<T | null> => {
      try {
        return await this.fetch<T>(url);
      } catch (err) {
        this.failures = this.failures.filter((line) => !line.startsWith(label));
        this.failures.push(`${label}：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    };

    const [stats, data, tiers] = await Promise.all([
      settle<unknown>(statsUrl(query), '阵容榜'),
      settle<unknown>(DATA_URL, '阵容数据'),
      settle<unknown>(TIERS_URL, '强化档位'),
    ]);
    if (!stats) {
      this.retryAt = this.now + 60_000;
      return this.empty(query, this.failures.join('；'));
    }

    const parsed = parseComps(stats, data, tiers);
    const comps = parsed.comps.filter((comp) => comp.games >= MIN_GAMES);
    const fetchedAt = new Date(this.now).toISOString();
    const catalog: MetatftCatalog = {
      ...parsed,
      comps,
      note: [
        `${parsed.patch || '版本未给'}（Set ${parsed.setNumber ?? '?'}）`,
        parsed.updatedAt ? `上游更新 ${parsed.updatedAt.slice(0, 16).replace('T', ' ')}` : '上游更新时间未给',
        `队列 ${query.queueId}`,
        `近 ${query.days} 天`,
        `${comps.length} 套样本 ≥ ${MIN_GAMES} 局`,
        ...this.failures,
      ].join('，'),
      sources: [
        { url: statsUrl(query), fetchedAt },
        { url: DATA_URL, fetchedAt },
        { url: TIERS_URL, fetchedAt },
      ],
    };
    this.cache = catalog;
    this.cacheKey = key;
    this.at = this.now;
    this.retryAt = 0;
    return catalog;
  }

  private cacheKey = '';

  /**
   * 已经取到的那一份，不发请求。局末的「与赛前榜对照」用它：那一页是在对局结束时生成的，
   * 不能为了写一句话去拉一次榜，也不该把一个 24MB 的静态表拖进结算窗口。
   */
  peek(): MetatftCatalog | null {
    return this.cache;
  }

  private empty(query: MetatftQuery, reason: string): MetatftCatalog {
    return {
      patch: '',
      setNumber: null,
      updatedAt: '',
      queueId: query.queueId,
      comps: [],
      note: `metatft 没取到（${reason}）`,
      sources: [],
    };
  }

  /** health 里显示的一句。 */
  get status(): string {
    if (this.cache) return this.cache.note;
    return this.failures.length > 0 ? this.failures.join('；') : '还没查过';
  }
}

/** 段位 → metatft 的 rank 参数：单双排的大师及以上。认不出的段位按全部段位处理。 */
export function ranksFrom(tier: string): string {
  const order = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
  const index = order.indexOf(tier.trim().toUpperCase());
  if (index < 0) return ALL_RANKS;
  return [...order.slice(index)].reverse().join(',');
}
