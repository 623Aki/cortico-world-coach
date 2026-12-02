/**
 * 云顶静态资料：CommunityDragon 的 `cdragon/tft/zh_cn.json`。
 *
 * 只解决一件事：metatft 的阵容里全是 apiName（`DA_18_Cassiopeia`、`DA_18_Defender_3`），
 * 人看不懂，模型也没法拿来回答。这一层把它们换成中文名、费用。
 *
 * 取舍：
 *   - 只取 `sets[<号码>]` 那一节，其余 Set 丢弃；整份文件 24MB，解析后只留几十个条目。
 *   - 换 Set 只改 `setNumber`，不改逻辑；号码取自 metatft 的 `tft_set`，不写死。
 *   - 认不出的 id 返回 null，输出层写「资料表未收录」，不拿名字猜。
 */
import { gunzipSync } from 'node:zlib';
import { request } from 'node:https';
import { assertAllowedUrl } from './allowlist.ts';

export const TFT_STATIC_URL = 'https://raw.communitydragon.org/latest/cdragon/tft/zh_cn.json';

/** 24MB 的原始文件，解析后只留一个 Set；两天重取一次足够。 */
const TTL_MS = 48 * 3600_000;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

export interface TftUnit {
  apiName: string;
  name: string;
  cost: number | null;
  /** 中文羁绊名，客户端给什么就存什么。 */
  traits: string[];
}

export interface TftStaticBook {
  setNumber: number | null;
  setName: string;
  unit(apiName: string): TftUnit | null;
  /** 按中文名或 apiName 找弈子，牌库计算器用。 */
  findUnit(nameOrApi: string): TftUnit | null;
  /** 这个 Set 的全部弈子，按费用从低到高。 */
  all(): TftUnit[];
  /** 羁绊 id 带件数（`DA_18_Defender_3`），这里去掉后缀再查。 */
  trait(apiName: string): string | null;
  note: string;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function traitBase(apiName: string): string {
  return apiName.replace(/_\d+$/, '');
}

/** 静态文件 → 一个 Set 的索引。`setNumber` 找不到时退到「数字最大的那个 Set」，并说明。 */
export function parseTftStatic(raw: unknown, setNumber: number | null): TftStaticBook {
  const sets = obj(obj(raw).sets);
  const numbers = Object.keys(sets)
    .map((key) => Number(key))
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b);
  const wanted = setNumber !== null && numbers.includes(setNumber) ? setNumber : numbers[numbers.length - 1] ?? null;
  const fallback = setNumber !== null && wanted !== setNumber;
  const section = wanted !== null ? obj(sets[String(wanted)]) : {};

  const units = new Map<string, TftUnit>();
  for (const row of Array.isArray(section.champions) ? section.champions : []) {
    const item = obj(row);
    const apiName = str(item.apiName);
    if (!apiName) continue;
    units.set(apiName, {
      apiName,
      name: str(item.name),
      cost: typeof item.cost === 'number' && Number.isInteger(item.cost) ? item.cost : null,
      traits: Array.isArray(item.traits) ? item.traits.filter((t): t is string => typeof t === 'string') : [],
    });
  }

  const traits = new Map<string, string>();
  for (const row of Array.isArray(section.traits) ? section.traits : []) {
    const item = obj(row);
    const apiName = str(item.apiName);
    if (!apiName) continue;
    traits.set(apiName, str(item.name));
  }

  const note = wanted === null
    ? '资料表里没有可用的 Set'
    : `资料表 Set ${wanted}（${str(section.name) || '名字未给'}）：${units.size} 个弈子、${traits.size} 个羁绊${
        fallback ? `；按 Set ${setNumber} 查，资料表里没有，临时用了 Set ${wanted}` : ''
      }`;

  const ordered = [...units.values()].sort((a, b) => (a.cost ?? 9) - (b.cost ?? 9) || a.name.localeCompare(b.name));
  const byName = new Map<string, TftUnit>();
  for (const unit of ordered) if (unit.name) byName.set(unit.name, unit);

  return {
    setNumber: wanted,
    setName: str(section.name),
    unit: (apiName) => units.get(apiName) ?? null,
    findUnit: (nameOrApi) => {
      const key = nameOrApi.trim();
      if (!key) return null;
      return units.get(key) ?? byName.get(key) ?? null;
    },
    all: () => ordered,
    trait: (apiName) => traits.get(traitBase(apiName)) ?? traits.get(apiName) ?? null,
    note,
  };
}

function fetchJson(url: string, timeoutMs = 60_000): Promise<unknown> {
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
            req.destroy(new Error(`静态资料超过 ${MAX_BODY_BYTES / 1024 / 1024}MB，已放弃`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 400) {
            reject(new Error(`静态资料应答 ${status}`));
            return;
          }
          try {
            const raw = Buffer.concat(chunks);
            const body = res.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
            resolve(JSON.parse(body.toString('utf8')));
          } catch {
            reject(new Error('静态资料不是 JSON'));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('静态资料超时')));
    req.on('error', reject);
    req.end();
  });
}

export class TftStaticSource {
  private book: TftStaticBook | null = null;
  private at = 0;
  private retryAt = 0;
  private failure = '';

  constructor(
    private readonly options: { fetchJson?(url: string): Promise<unknown>; now?(): number; ttlMs?: number } = {},
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  async load(setNumber: number | null): Promise<TftStaticBook | null> {
    if (this.book && this.book.setNumber === setNumber && this.now - this.at < (this.options.ttlMs ?? TTL_MS)) {
      return this.book;
    }
    if (this.now < this.retryAt) return this.book;
    try {
      const get = this.options.fetchJson ?? fetchJson;
      this.book = parseTftStatic(await get(TFT_STATIC_URL), setNumber);
      this.at = this.now;
      this.retryAt = 0;
      this.failure = '';
      return this.book;
    } catch (err) {
      this.failure = err instanceof Error ? err.message : String(err);
      this.retryAt = this.now + 5 * 60_000;
      return null;
    }
  }

  get status(): string {
    if (this.failure) return `静态资料没取到：${this.failure}`;
    return this.book ? this.book.note : '还没取过静态资料';
  }

  /**
   * 已经加载过的那一份，不发请求。局末一页把 `DA_` id 换成中文名用它：结算时不该为了几个
   * 名字去取 24MB；没加载过就让那一行写「资料表未收录」。
   */
  cached(): TftStaticBook | null {
    return this.book;
  }
}
