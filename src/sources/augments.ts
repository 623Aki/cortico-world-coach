/**
 * 海克斯强化的资料与强度：国服官网资源表 + 101 的公开榜单。
 *
 * 只碰两个域名，都只发不带的 GET，不发任何玩家标识（没有 puuid、没有召唤师名、没有对局 id）：
 *   - `game.gtimg.cn`：强化中文名、稀有度、效果文本。241 条，滞后于客户端一个版本左右。
 *   - `mlol.qt.qq.com`：101 的强化胜率榜，按日快照，返回一个用 `#` 和 `_` 编码的长字符串。
 *
 * 表里没有的强化（实测 `Overextender` 就不在）不猜、不套用近似名，返回 `id: null` 让上层说"资料表未收录"。
 */
import { request } from 'node:https';
import type { SourceRef } from '../format.ts';
import { assertAllowedUrl } from './allowlist.ts';

export const AUGMENT_TABLE_URL = 'https://game.gtimg.cn/images/lol/act/img/js/kiwi/kiwi_augments.json';
export const AUGMENT_RANK_URL =
  'https://mlol.qt.qq.com/go/battle_info/odp_proxy/fuwen_aram_rune_rank_v2?augmentid_level=255';

/** How long a fetched table stays good. Both change daily at most. */
const TABLE_TTL_MS = 6 * 3600_000;
const RANK_TTL_MS = 30 * 60_000;

/**
 * 失败后的冷却：页面每 2 秒拉一次状态、每次都会走到 `load()`，端点挂掉时不能每 2 秒叠一次
 * 8 秒超时的请求。冷却期内直接返回上一次的缓存与失败说明。
 */
const RETRY_MS = 60_000;

export type AugmentLevel = 'silver' | 'gold' | 'prismatic' | '';

/** 一个强化在"该不该选"这件事上需要的全部字段。 */
export interface AugmentInfo {
  /** 客户端日志里的 `szAugmentName`，如 `ARAM_ThreadtheNeedle`。 */
  apiName: string;
  /** gtimg 的数值 id，榜单用它；资料表没有这条时为 null。 */
  id: number | null;
  nameCn: string;
  level: AugmentLevel;
  desc: string;
  /** 0–1；榜单没有这条或没取到榜单时为 null。 */
  win: number | null;
  winRank: number | null;
  pick: number | null;
}

export interface AugmentCatalog {
  get(apiName: string): AugmentInfo;
  /** 榜单快照日期 `YYYYMMDD`，没取到是空串。 */
  rankDate: string;
  /** 资料表条数与榜单条数，进 health 与事件脚注。 */
  note: string;
  /** 每条外部数据的地址与取数时间（M6.1）；没取到的源不在这里。 */
  sources: readonly SourceRef[];
}

const LEVELS: Record<string, AugmentLevel> = {
  kSilver: 'silver',
  kGold: 'gold',
  kPrismatic: 'prismatic',
};

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** gtimg 那张表 → `apiName → 基本信息`。字段随版本变过，所以全部按"取不到就当空"处理。 */
export function parseKiwiTable(raw: unknown): Map<string, AugmentInfo> {
  const out = new Map<string, AugmentInfo>();
  if (!Array.isArray(raw)) return out;
  for (const row of raw) {
    const item = (row ?? {}) as Record<string, unknown>;
    const apiName = str(item.name_en);
    if (!apiName) continue;
    out.set(apiName, {
      apiName,
      id: num(item.augmentID),
      nameCn: str(item.name_cn),
      level: LEVELS[str(item.level)] ?? '',
      desc: str(item.tooltip) || str(item.desc),
      win: null,
      winRank: null,
      pick: null,
    });
  }
  return out;
}

/**
 * 101 的榜单 → `id → 强度`。真正的数据藏在一段 JSON 字符串里：`_fieldValues` 的某个值是
 * `{"dtstatdate":"20261124","augmentlist":"id_pick_pickRank_..._win_winRank_..."}`，字段之间用 `_`、
 * 记录之间用 `#`。下标是位置编码，改动只可能是官方换列，所以这里只认已经验证过的 0/2/3/5/6。
 */
export function parseRankTable(raw: unknown): { date: string; rows: Map<number, { win: number; winRank: number; pick: number }> } {
  const rows = new Map<number, { win: number; winRank: number; pick: number }>();
  const empty = { date: '', rows };
  const payload = raw as { data?: { _fieldValues?: Record<string, unknown> } };
  const fields = payload?.data?._fieldValues;
  if (!fields || typeof fields !== 'object') return empty;

  const encoded = Object.values(fields).find(
    (value): value is string => typeof value === 'string' && value.includes('augmentlist'),
  );
  if (!encoded) return empty;

  let inner: { dtstatdate?: unknown; augmentlist?: unknown };
  try {
    inner = JSON.parse(encoded) as typeof inner;
  } catch {
    return empty;
  }
  if (typeof inner.augmentlist !== 'string') return empty;

  for (const record of inner.augmentlist.split('#')) {
    const f = record.split('_');
    if (f.length < 7) continue;
    const id = Number(f[0]);
    const pick = Number(f[2]);
    const win = Number(f[5]);
    const winRank = Number(f[6]);
    if (!Number.isInteger(id)) continue;
    rows.set(id, { win, winRank, pick });
  }
  return { date: typeof inner.dtstatdate === 'string' ? inner.dtstatdate : '', rows };
}

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  // 每一个真实请求都先过白名单：改地址时不会悄悄发到别的域名。
  assertAllowedUrl(url);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET', headers, timeout: 8000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 400) {
          reject(new Error(`${new URL(url).host} answered ${status}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error(`${new URL(url).host} did not return JSON`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${new URL(url).host} timed out`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 资料与榜单的缓存视图。取不到就退回"没有资料"——不拿上一次的旧数据冒充这一次，
 * 因为强化里"过期建议"比"没有建议"更有害。
 */
export class AugmentSource {
  private table: { at: number; map: Map<string, AugmentInfo> } | null = null;
  private rank: { at: number; date: string; rows: Map<number, { win: number; winRank: number; pick: number }> } | null =
    null;
  private failures: string[] = [];
  /** 冷却到什么时候。失败后置为 `now + RETRY_MS`，期间 `refresh()` 直接返回。 */
  private retryAt = 0;
  /** 在途的刷新：页面刷新与工具调用撞在一起时合并成一次请求。 */
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly options: {
      fetchJson?(url: string, headers?: Record<string, string>): Promise<unknown>;
      now?(): number;
    } = {},
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** 记一次来源失败：同一来源只留最后一条，并进入冷却。 */
  private fail(prefix: '资料表' | '榜单', err: unknown): void {
    const message = `${prefix}：${err instanceof Error ? err.message : String(err)}`;
    this.failures = this.failures.filter((line) => !line.startsWith(prefix));
    this.failures.push(message);
    this.retryAt = this.now + RETRY_MS;
  }

  private async refresh(): Promise<void> {
    if (this.now < this.retryAt) return;
    const fetch = this.options.fetchJson ?? fetchJson;
    if (!this.table || this.now - this.table.at > TABLE_TTL_MS) {
      try {
        this.table = { at: this.now, map: parseKiwiTable(await fetch(AUGMENT_TABLE_URL, { 'User-Agent': 'Mozilla/5.0' })) };
        this.failures = this.failures.filter((f) => !f.startsWith('资料表'));
      } catch (err) {
        this.fail('资料表', err);
      }
    }
    if (!this.rank || this.now - this.rank.at > RANK_TTL_MS) {
      try {
        const parsed = parseRankTable(
          await fetch(AUGMENT_RANK_URL, {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0',
            Referer: 'https://101.qq.com/',
          }),
        );
        this.rank = { at: this.now, date: parsed.date, rows: parsed.rows };
        this.failures = this.failures.filter((f) => !f.startsWith('榜单'));
      } catch (err) {
        this.fail('榜单', err);
      }
    }
  }

  /** 并发的 `load()` 共用一次刷新：页面 2 秒一拉，不能叠成并行的同一批请求。 */
  private refreshOnce(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.refresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async load(): Promise<AugmentCatalog> {
    await this.refreshOnce();
    const table = this.table?.map ?? new Map<string, AugmentInfo>();
    const rank = this.rank;
    const failures = [...this.failures];

    const get = (apiName: string): AugmentInfo => {
      const base = table.get(apiName);
      if (!base) {
        return { apiName, id: null, nameCn: '', level: '', desc: '', win: null, winRank: null, pick: null };
      }
      const row = base.id !== null ? rank?.rows.get(base.id) : undefined;
      return row ? { ...base, win: row.win, winRank: row.winRank, pick: row.pick } : base;
    };

    const note = [
      `资料表 ${table.size} 条`,
      rank && rank.rows.size > 0 ? `榜单 ${rank.rows.size} 条（${rank.date || '日期未给'}）` : '榜单没取到',
      ...failures,
      this.now < this.retryAt ? `上次失败，${Math.ceil((this.retryAt - this.now) / 1000)} 秒后再试` : '',
    ]
      .filter(Boolean)
      .join('，');

    const sources: SourceRef[] = [];
    if (this.table) sources.push({ url: AUGMENT_TABLE_URL, fetchedAt: new Date(this.table.at).toISOString() });
    if (rank) sources.push({ url: AUGMENT_RANK_URL, fetchedAt: new Date(rank.at).toISOString() });

    return { get, rankDate: rank?.date ?? '', note, sources };
  }
}
