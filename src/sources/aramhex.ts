/**
 * 海克斯大乱斗的「英雄 × 海克斯」数据：`czgreat/aramhex-data`（CC BY-NC 4.0）。
 *
 * 为什么换这个源：101 的 `fuwen_aram_rune_rank_v2` 只有全局强化榜，回答不了「这个英雄拿这三张哪张
 * 好」；这份数据是按英雄切好的，带样本量与低样本标记，正好对上三选一的那一刻。
 *
 * 三份文件，按需分级：
 *   latest.json      —— 版本、快照时间、对局数、当前数据所在路径（30KB，先读它）
 *   heroes.json      —— 每个英雄的胜率 / 名次 / 选取率（30KB，赛前建议用）
 *   hero_augments.json —— 英雄 × 强化的矩阵（2.4MB，进对局后后台预热，第一次三选一之前就好了）
 *
 * 边界与口径：
 *   - 只读，不带任何玩家标识；许可是 CC BY-NC 4.0，非商用，输出必须带署名与快照时间。
 *   - `low_sample` 是上游给的样本不足标记，必须显式带出去，不能和正常样本混在一起排序。
 *   - 版本对不上（数据版本 ≠ 客户端版本）时先说差异再给内容，不静默混用。
 *   - 取不到就是一句原因，不拿旧数据冒充这一次。
 */
import { gunzipSync } from 'node:zlib';
import { request } from 'node:https';
import type { SourceRef } from '../format.ts';
import { assertAllowedUrl } from './allowlist.ts';

export const ARAMHEX_BASE = 'https://raw.githubusercontent.com/czgreat/aramhex-data/main';

/** 上限比最大的那份文件（2.4MB）留一倍余量，防止上游改坏把内存吃光。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** 主文件每天更新一次，6 小时的重取已经很勤了。 */
const TTL_MS = 6 * 3600_000;

export const ARAMHEX_LICENSE = 'CC BY-NC 4.0（czgreat/aramhex-data，非商用）';

export interface HeroStat {
  championId: number;
  /** 中文英雄名，来自上游。 */
  name: string;
  title: string;
  /** 0–1。 */
  win: number;
  /** 0–1。 */
  pick: number;
  /** 1 = 最强。 */
  rank: number;
  games: number;
  lowSample: boolean;
}

export interface HeroAugmentStat {
  games: number;
  win: number;
  wins: number;
  lowSample: boolean;
}

export interface AramhexDataset {
  patch: string;
  /** 快照时间，ISO。 */
  snapshotAt: string;
  matches: number;
  /** 数据所在路径，取子文件用。 */
  path: string;
}

export interface AramhexCatalog {
  /** 数据版本、快照时间、对局数、许可，直接贴在输出脚注里。 */
  note: string;
  /** 每条外部数据的地址与取数时间（M6.1）；没取到的源不在这里。 */
  sources: readonly SourceRef[];
  dataset: AramhexDataset | null;
  hero(championId: number | null | undefined): HeroStat | null;
  /** 名次从高到低的前几个英雄，用来回答「本模式现在什么强」。 */
  top(limit: number): HeroStat[];
  /** 英雄 × 强化；矩阵还没预热好时返回 null，调用方据此退回全局榜。 */
  heroAugment(championId: number | null | undefined, augmentId: number | null | undefined): HeroAugmentStat | null;
  /** 矩阵的状态：`ready` / `loading` / `off` / 失败原因。 */
  matrixNote: string;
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

/** `heroes.json` → `championId → 该英雄的强度`。字段缺一条就跳过这一条，不补 0。 */
export function parseHeroStats(raw: unknown): Map<number, HeroStat> {
  const out = new Map<number, HeroStat>();
  for (const [key, value] of Object.entries(obj(raw))) {
    const id = Number(key);
    if (!Number.isInteger(id) || id <= 0) continue;
    const row = obj(value);
    const win = num(row.win_rate);
    const pick = num(row.pick_rate);
    const rank = num(row.rank);
    const games = num(row.games);
    if (win === null || rank === null) continue;
    out.set(id, {
      championId: id,
      name: str(row.name),
      title: str(row.title),
      win,
      pick: pick ?? 0,
      rank,
      games: games ?? 0,
      lowSample: row.low_sample === true,
    });
  }
  return out;
}

/** `hero_augments.json` → `championId → augmentId → 战绩`。 */
export function parseHeroAugments(raw: unknown): Map<number, Map<number, HeroAugmentStat>> {
  const out = new Map<number, Map<number, HeroAugmentStat>>();
  for (const [heroKey, heroValue] of Object.entries(obj(raw))) {
    const heroId = Number(heroKey);
    if (!Number.isInteger(heroId) || heroId <= 0) continue;
    const inner = new Map<number, HeroAugmentStat>();
    for (const [augKey, augValue] of Object.entries(obj(heroValue))) {
      const augId = Number(augKey);
      if (!Number.isInteger(augId) || augId <= 0) continue;
      const row = obj(augValue);
      const win = num(row.win_rate);
      const games = num(row.games);
      if (win === null || games === null) continue;
      inner.set(augId, { games, win, wins: num(row.wins) ?? 0, lowSample: row.low_sample === true });
    }
    if (inner.size > 0) out.set(heroId, inner);
  }
  return out;
}

/** `latest.json` → 版本与路径。缺 `path` 就没法拼子文件地址，按取不到处理。 */
export function parseLatest(raw: unknown): AramhexDataset | null {
  const row = obj(raw);
  const path = str(row.path);
  const patch = str(row.patch);
  if (!path || !patch) return null;
  return {
    patch,
    snapshotAt: str(row.snapshot_at),
    matches: num(row.matches) ?? 0,
    path: path.replace(/^\/+|\/+$/g, ''),
  };
}

/** 一次 GET，接受 gzip。2.4MB 的矩阵压缩后只有几百 KB，滚动更新时才不会卡一下。 */
function fetchJson(url: string, timeoutMs = 20_000): Promise<unknown> {
  // 白名单在这里兜底：这个模块只允许 raw.githubusercontent.com 上的 aramhex-data 路径。
  assertAllowedUrl(url);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': 'cortico-world-coach', Accept: 'application/json', 'Accept-Encoding': 'gzip' },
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
            let body = Buffer.concat(chunks);
            if (res.headers['content-encoding'] === 'gzip') body = gunzipSync(body);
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

export class AramhexSource {
  private dataset: AramhexDataset | null = null;
  private heroes = new Map<number, HeroStat>();
  private matrix: Map<number, Map<number, HeroAugmentStat>> | null = null;
  private at = 0;
  /** 失败后的冷却：榜单挂了也不能每次工具调用都去撞一次。 */
  private retryAt = 0;
  private failures: string[] = [];
  private matrixState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  private matrixFailure = '';
  private matrixNotes = '';
  private inflight: Promise<void> | null = null;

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

  private async fetch<T>(path: string): Promise<T> {
    const get = this.options.fetchJson ?? fetchJson;
    return (await get(`${ARAMHEX_BASE}/${path}`)) as T;
  }

  /** 版本与英雄榜。失败不抛：`dataset` 为 null，`note` 写明原因。 */
  private async refreshBase(): Promise<void> {
    if (this.dataset && this.now - this.at < (this.options.ttlMs ?? TTL_MS)) return;
    if (this.now < this.retryAt) return;
    try {
      const latest = parseLatest(await this.fetch('latest.json'));
      if (!latest) throw new Error('latest.json 里没有 patch / path');
      this.heroes = parseHeroStats(await this.fetch(`${latest.path}/heroes.json`));
      this.dataset = latest;
      this.at = this.now;
      this.failures = this.failures.filter((f) => !f.startsWith('英雄榜'));
      this.retryAt = 0;
    } catch (err) {
      this.failures.push(`英雄榜：${err instanceof Error ? err.message : String(err)}`);
      this.retryAt = this.now + 60_000;
    }
  }

  /**
   * 预热「英雄 × 强化」矩阵。2.4MB，只在进海克斯对局时调一次，后面 6 小时都用缓存。
   * 并发调用合并成一次；失败只记原因，不重试——下一局再试。
   */
  warm(): void {
    if (this.matrixState === 'loading' || this.matrixState === 'ready') return;
    if (this.inflight) return;
    this.matrixState = 'loading';
    this.inflight = (async () => {
      try {
        await this.refreshBase();
        if (!this.dataset) throw new Error('没有版本路径，矩阵取不到');
        this.matrix = parseHeroAugments(await this.fetch(`${this.dataset.path}/hero_augments.json`));
        this.matrixState = 'ready';
        this.matrixNotes = `英雄 × 强化 ${this.matrix.size} 个英雄`;
      } catch (err) {
        this.matrixState = 'failed';
        this.matrixFailure = err instanceof Error ? err.message : String(err);
        this.matrixNotes = `英雄 × 强化取不到：${this.matrixFailure}`;
      } finally {
        this.inflight = null;
      }
    })();
  }

  /** 等矩阵就绪（工具调用可以等，事件推送不等）。等不到就返回当前状态。 */
  async ready(timeoutMs = 15_000): Promise<void> {
    this.warm();
    const inflight = this.inflight;
    if (!inflight) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([inflight, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async load(): Promise<AramhexCatalog> {
    await this.refreshBase();
    const dataset = this.dataset;
    const heroes = this.heroes;
    const matrix = this.matrix;
    const failures = [...this.failures];
    const ranked = [...heroes.values()].sort((a, b) => a.rank - b.rank);

    const sources: SourceRef[] = dataset && this.at
      ? [{ url: `${ARAMHEX_BASE}/latest.json`, fetchedAt: new Date(this.at).toISOString(), license: ARAMHEX_LICENSE }]
      : [];

    const note = dataset
      ? [
          `aramhex-data ${dataset.patch}`,
          dataset.snapshotAt ? `快照 ${dataset.snapshotAt.slice(0, 10)}` : '快照时间未给',
          dataset.matches > 0 ? `${(dataset.matches / 10000).toFixed(0)} 万局` : '对局数未给',
          ARAMHEX_LICENSE,
          ...failures,
        ].join('，')
      : `aramhex-data 没取到${failures.length > 0 ? `（${failures.join('；')}）` : ''}`;

    return {
      note,
      sources,
      dataset,
      hero: (championId) => {
        if (typeof championId !== 'number' || !Number.isInteger(championId)) return null;
        return heroes.get(championId) ?? null;
      },
      top: (limit) => (limit > 0 ? ranked.slice(0, limit) : []),
      heroAugment: (championId, augmentId) => {
        if (!matrix) return null;
        if (typeof championId !== 'number' || typeof augmentId !== 'number') return null;
        return matrix.get(championId)?.get(augmentId) ?? null;
      },
      matrixNote:
        matrix !== null
          ? this.matrixNotes
          : this.matrixState === 'failed'
            ? this.matrixNotes
            : this.matrixState === 'loading'
              ? '英雄 × 强化还在取（2.4MB，进对局时后台预热）'
              : '英雄 × 强化还没开始取',
    };
  }
}
