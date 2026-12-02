/**
 * 峡谷（经典模式）英雄强度榜：101 的 `lol_101strategy`（`mlol.qt.qq.com`，国服口径）。
 *
 * 这一份补的正是 `M3.1` 里那句「峡谷没有可信的公开胜率源」——以前这句话是对的，现在是过时的：
 * 101 数据站有按**分路**切好的榜单，字段是名次 / 胜率 / 选取率 / 禁用率 / 段位档（T0–T4），
 * 快照按日更新。选人阶段要的「谁强、谁该被禁」只能从这一份来。
 *
 * 接口形状（实测 2026-11-27，客户端 16.23，快照 20261126）：
 *   GET /go/battle_info/odp_proxy/lol_101strategy
 *       ?itier=255&lane=MIDDLE&version_id=16.23&sort_metric=1&sort_order=2
 *   → { code: 0, data: { _fieldValues: { R17960: "<一段 JSON 字符串>" } } }
 *   内层 { dtstatdate: "20261126", datadetails: "1_105_T0_MIDDLE_52.96_5.36_13.72_268,31,75_0_0_0#..." }
 *
 * 四条不可回退的约束：
 *   1. `lane` 必须**大写**（`MIDDLE` / `BOTTOM` / `SUPPORT` / `JUNGLE` / `TOP` / `ALL`）。
 *      传小写 `mid` 不报错，`result` 直接空——这是最容易误判成「接口挂了」的地方（实测）。
 *   2. `version_id` 用客户端版本前两段；上游没有这个版本的数据时依次退到版本列表的下一个，
 *      退版本这件事必须写进 `note`，不能让读者以为是当前版本的数据。
 *   3. 切分只能按 `#`：`a[7]` 是「克制英雄」的逗号列表，先按逗号切会把一条记录劈成两半。
 *   4. 取不到就是一句原因，不拿上一版的数据冒充这一次。
 *
 * 字段语义（与原站前端一致）：rank / heroId / tier / lane / 胜率 / 选取率 / 禁用率 /
 * 克制英雄 / 名次变化 / 日均涨幅 / 是否热门。前七项缺一条就丢掉这一行，不补 0。
 */
import { request } from 'node:https';
import type { SourceRef } from '../format.ts';
import { assertAllowedUrl } from './allowlist.ts';

const RANK_URL = 'https://mlol.qt.qq.com/go/battle_info/odp_proxy/lol_101strategy';
const VERSION_URL = 'https://mlol.qt.qq.com/go/database/versionlist?zone=lol&from=h5';

/** 快照按日更新，6 小时的重取已经很勤了。 */
const TTL_MS = 6 * 3600_000;
/** 失败后的冷却：榜单挂了也不能每次工具调用都去撞一次。 */
const RETRY_MS = 60_000;

/** 段位档。255 = 所有段位（101 自己给这个值，别的档位要另配）。 */
export const RIFT_TIER_ALL = 255;

export type RiftLane = 'ALL' | 'TOP' | 'JUNGLE' | 'MIDDLE' | 'BOTTOM' | 'SUPPORT';

/** 客户端给的 `assignedPosition` → 接口要的 `lane`。认不出的位置退回 `ALL`，不猜分路。 */
export function laneOf(position: string | null | undefined): RiftLane {
  switch ((position ?? '').toUpperCase()) {
    case 'TOP':
      return 'TOP';
    case 'JUNGLE':
      return 'JUNGLE';
    case 'MIDDLE':
    case 'MID':
      return 'MIDDLE';
    case 'BOTTOM':
    case 'ADC':
      return 'BOTTOM';
    case 'UTILITY':
    case 'SUPPORT':
      return 'SUPPORT';
    default:
      return 'ALL';
  }
}

/** 中文分路名，输出用。`ALL` 说「全位置」，不叫「全部」。 */
export function laneLabel(lane: RiftLane): string {
  switch (lane) {
    case 'TOP':
      return '上路';
    case 'JUNGLE':
      return '打野';
    case 'MIDDLE':
      return '中路';
    case 'BOTTOM':
      return '下路';
    case 'SUPPORT':
      return '辅助';
    default:
      return '全位置';
  }
}

export interface RiftHeroStat {
  /** 1 = 该分路最强。 */
  rank: number;
  championId: number;
  /** `T0`–`T4`：上游按胜率等指标分的档，`T0` 最高。 */
  tier: string;
  /** 0–1。 */
  win: number;
  /** 0–1。 */
  pick: number;
  /** 0–1。 */
  ban: number;
  /** 名次变化，正数是往上爬。上游没给就是 null。 */
  rankChange: number | null;
  hot: boolean;
  /** 上游给的「克制」英雄 id，最多三个。没有就是空数组。 */
  counters: number[];
}

export interface RiftRankBoard {
  lane: RiftLane;
  /** 榜单对应的版本，如 `16.23`。 */
  version: string;
  /** 客户端要的版本；与 `version` 不同说明退了一版。 */
  askedVersion: string;
  /** 上游快照日期，`20261126`。 */
  statDate: string;
  rows: RiftHeroStat[];
}

export interface RiftRankCatalog {
  /** 一句话口径：版本、快照日、段位档、退版说明。直接贴在输出脚注里。 */
  note: string;
  sources: readonly SourceRef[];
  board: RiftRankBoard | null;
  hero(championId: number | null | undefined): RiftHeroStat | null;
  /** 名次从高到低的前几个。 */
  top(limit: number): RiftHeroStat[];
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function rate(text: string): number | null {
  // 空字段先挡住：`Number('')` 是 0，会被当成「胜率 0%」混进榜里。
  if (text.trim().length === 0) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  // 上游给的是百分数（52.96），这里统一换成 0–1，与 aramhex 的字段同口径。
  return value / 100;
}

/**
 * `datadetails` → 榜单行。按 `#` 切记录、按 `_` 切字段——**不能**先按逗号切，
 * 第 8 个字段是「克制英雄」的逗号列表（`268,31,75`），先切逗号会把一条记录劈成两半。
 */
export function parseDatadetails(details: string, lane: RiftLane): RiftHeroStat[] {
  const out: RiftHeroStat[] = [];
  for (const record of details.split('#')) {
    if (!record) continue;
    const f = record.split('_');
    if (f.length < 7) continue;
    const rank = Number(f[0]);
    const championId = Number(f[1]);
    const win = rate(f[4]);
    const pick = rate(f[5]);
    const ban = rate(f[6]);
    if (!Number.isInteger(rank) || !Number.isInteger(championId) || championId <= 0) continue;
    if (win === null || pick === null || ban === null) continue;
    const counters = (f[7] ?? '')
      .split(',')
      .map((item) => Number(item))
      .filter((id) => Number.isInteger(id) && id > 0);
    const change = Number(f[8]);
    out.push({
      rank,
      championId,
      tier: str(f[2]).toUpperCase(),
      win,
      pick,
      ban,
      rankChange: Number.isFinite(change) ? change : null,
      hot: f[10] === '1',
      counters,
    });
  }
  // 上游已按 sort_metric 排好；再按 rank 排一次是为了不依赖它的顺序。
  return out.sort((a, b) => a.rank - b.rank);
}

/**
 * 应答 → 榜单。`_fieldValues` 的键是 SQL 别名（实测 `R17960`），不能写死：
 * 逐个值找「能解析成带 `datadetails` 的 JSON」的那一个。空字符串 = 这个版本没有数据。
 */
export function parseBoard(raw: unknown, lane: RiftLane, version: string, askedVersion = version): RiftRankBoard | null {
  const data = obj(obj(raw).data);
  const values = obj(data._fieldValues);
  for (const value of Object.values(values)) {
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    let inner: Record<string, unknown>;
    try {
      inner = obj(JSON.parse(value));
    } catch {
      continue;
    }
    const details = str(inner.datadetails);
    if (!details) continue;
    const rows = parseDatadetails(details, lane);
    if (rows.length === 0) continue;
    return { lane, version, askedVersion, statDate: str(inner.dtstatdate), rows };
  }
  return null;
}

/** 版本列表 → `['16.23', '16.22', …]`。 */
export function parseVersionList(raw: unknown): string[] {
  const list = obj(raw).data;
  if (!Array.isArray(list)) return [];
  return list.map((row) => str(obj(row).name)).filter((name) => /^\d+\.\d+/.test(name));
}

/** `16.23.840.6595` → `16.23`。与 `format.ts` 的 `versionNote` 同口径。 */
export function shortPatch(patch: string): string {
  const parts = (patch ?? '').split('.');
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : '';
}

/** 一次 GET。Referer 可有可无（实测都答 200），带上只是与站点自己的请求一致。 */
function fetchJson(url: string, timeoutMs = 8000): Promise<unknown> {
  assertAllowedUrl(url);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': 'cortico-world-coach', Accept: 'application/json', Referer: 'https://101.qq.com/' },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 400) {
            reject(new Error(`${new URL(url).pathname} 应答 ${status}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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

/**
 * 峡谷榜单的取数器。一个实例按需拉「某一路 × 某版本」的表，缓存 6 小时；
 * 同时记住版本列表与每一次失败的原因，`note` 里说得清是「没配置」「没取到」还是「退了版本」。
 */
export class RiftRankSource {
  private versions: string[] = [];
  private versionsAt = 0;
  /** `lane|version` → 表，避免同一路反复拉。 */
  private boards = new Map<string, { at: number; board: RiftRankBoard }>();
  private retryAt = 0;
  private failures: string[] = [];
  private lastNote = '还没取过';

  constructor(
    private readonly options: {
      fetchJson?(url: string): Promise<unknown>;
      now?(): number;
      ttlMs?: number;
      tier?: number;
    } = {},
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async fetch<T>(url: string): Promise<T> {
    const get = this.options.fetchJson ?? fetchJson;
    return (await get(url)) as T;
  }

  private boardUrl(lane: RiftLane, version: string): string {
    const tier = this.options.tier ?? RIFT_TIER_ALL;
    return `${RANK_URL}?itier=${tier}&lane=${lane}&version_id=${encodeURIComponent(version)}&sort_metric=1&sort_order=2`;
  }

  /** 版本列表；拉不到就返回空数组（此时直接用客户端版本，失败会记在 `note` 里）。 */
  private async versionList(): Promise<string[]> {
    if (this.versions.length > 0 && this.now - this.versionsAt < (this.options.ttlMs ?? TTL_MS)) return this.versions;
    try {
      const list = parseVersionList(await this.fetch(VERSION_URL));
      if (list.length > 0) {
        this.versions = list;
        this.versionsAt = this.now;
      }
    } catch {
      // 版本列表只是「退版」用的，取不到不影响主路径。
    }
    return this.versions;
  }

  /**
   * 拉一路的表。`patch` 是客户端版本（`16.23.840.6595`）。
   *
   * 顺序：客户端版本 → 版本列表的第一个 → 第二个。上游对新版本有一两天的空窗期，
   * 站点自己也是这么退的；但退版必须在 `note` 里说出来，否则读者会当成当前版本的数据。
   */
  async load(lane: RiftLane, patch: string): Promise<RiftRankCatalog> {
    const asked = shortPatch(patch);
    const cached = this.boards.get(`${lane}|${asked}`);
    if (cached && this.now - cached.at < (this.options.ttlMs ?? TTL_MS)) return this.catalog(cached.board);
    if (this.now < this.retryAt) {
      return this.catalog(cached?.board ?? null, `峡谷榜刚失败过，${Math.ceil((this.retryAt - this.now) / 1000)} 秒后再试`);
    }

    const list = await this.versionList();
    const candidates = [...new Set([asked, ...list.slice(0, 2)].filter((v) => v.length > 0))];
    let hardError = false;
    for (const version of candidates) {
      try {
        const board = parseBoard(await this.fetch(this.boardUrl(lane, version)), lane, version, asked || version);
        if (!board) continue;
        this.boards.set(`${lane}|${asked}`, { at: this.now, board });
        this.failures = this.failures.filter((f) => !f.startsWith('峡谷'));
        this.retryAt = 0;
        this.lastNote = 'ok';
        return this.catalog(board);
      } catch (err) {
        this.failures.push(`峡谷榜：${err instanceof Error ? err.message : String(err)}`);
        this.retryAt = this.now + RETRY_MS;
        hardError = true;
        break;
      }
    }

    // 一条都没有：可能是这个版本还没出数据，也可能接口挂了，两种说法不一样。
    if (!hardError) {
      this.failures.push(`峡谷榜：${candidates.join(' / ')} 都没有数据（上游还没出这一版）`);
    }
    this.retryAt = this.now + RETRY_MS;
    this.lastNote = hardError ? 'failed' : 'empty';
    return this.catalog(null);
  }

  private catalog(board: RiftRankBoard | null, extra = ''): RiftRankCatalog {
    const rows = board?.rows ?? [];
    const tier = this.options.tier ?? RIFT_TIER_ALL;
    const tierText = tier === RIFT_TIER_ALL ? '所有段位' : `段位档 ${tier}`;
    const note = board
      ? [
          `101 峡谷英雄榜 ${board.version}（${laneLabel(board.lane)}，${tierText}）`,
          board.statDate ? `快照 ${board.statDate}` : '快照日期未给',
          board.version !== board.askedVersion ? `客户端 ${board.askedVersion} 尚无数据，退到 ${board.version}` : '',
          `${rows.length} 个英雄`,
          this.failures.join('；'),
          extra,
        ]
          .filter((part) => part.length > 0)
          .join('，')
      : `101 峡谷英雄榜没取到${this.failures.length > 0 ? `（${this.failures.join('；')}）` : ''}${extra ? `，${extra}` : ''}`;

    const sources: SourceRef[] =
      board && this.now
        ? [{ url: RANK_URL, fetchedAt: new Date(this.now).toISOString(), license: '101 数据站（腾讯）公开数据，仅本地自用' }]
        : [];

    return {
      note,
      sources,
      board,
      hero: (championId) => {
        if (typeof championId !== 'number' || !Number.isInteger(championId)) return null;
        return rows.find((row) => row.championId === championId) ?? null;
      },
      top: (limit) => (limit > 0 ? rows.slice(0, limit) : []),
    };
  }

  /** 给 `coach_health` 的一句状态。 */
  get status(): string {
    if (this.lastNote === 'ok') return '101 峡谷英雄榜：已接上';
    if (this.lastNote === 'empty') return '101 峡谷英雄榜：上游这一版还没数据';
    if (this.lastNote === 'failed') return '101 峡谷英雄榜：这次没取到';
    return `101 峡谷英雄榜：${this.lastNote}`;
  }

  /** 测试与诊断用：当前缓存了几路。 */
  get cachedLanes(): string[] {
    return [...this.boards.keys()];
  }
}
