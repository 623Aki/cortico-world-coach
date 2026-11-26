/**
 * 英雄资料表：客户端自己的 `champion-summary.json`。
 *
 * 不联网、不加白名单：这份文件每个客户端都带（`/lol-game-data/assets/v1/champion-summary.json`），
 * 中文名与职业（roles）随客户端语言给，正好对上选人阶段只给数字 id 的那一侧。
 *
 * 只读一次，跟着客户端生命周期走；读不到就是「职业客户端没给」，不拿别名去猜职业。
 */
import type { ClientCredentials } from './lcu.ts';
import { lcuGet } from './lcu.ts';

export const CHAMPION_SUMMARY_PATH = '/lol-game-data/assets/v1/champion-summary.json';

export interface ChampionInfo {
  id: number;
  /** 客户端语言下的名字，如「劫」。 */
  name: string;
  /** 资源别名，如 `Zed`。icreate 日志里的英雄名就是它。 */
  alias: string;
  /** 职业标签，如 `mage` / `fighter`；客户端没给就是空数组。 */
  roles: string[];
}

export interface ChampionBook {
  byId(id: number | null | undefined): ChampionInfo | null;
  /** 大小写不敏感，因为日志与资源两侧的大小写不保证一致。 */
  byAlias(alias: string): ChampionInfo | null;
  readonly size: number;
}

class Book implements ChampionBook {
  private readonly ids = new Map<number, ChampionInfo>();
  private readonly aliases = new Map<string, ChampionInfo>();

  constructor(entries: ChampionInfo[]) {
    for (const entry of entries) {
      this.ids.set(entry.id, entry);
      if (entry.alias) this.aliases.set(entry.alias.toLowerCase(), entry);
    }
  }

  get size(): number {
    return this.ids.size;
  }

  byId(id: number | null | undefined): ChampionInfo | null {
    if (typeof id !== 'number' || !Number.isInteger(id)) return null;
    return this.ids.get(id) ?? null;
  }

  byAlias(alias: string): ChampionInfo | null {
    const key = alias.trim().toLowerCase();
    if (!key) return null;
    return this.aliases.get(key) ?? null;
  }
}

/**
 * 资源文件 → 索引。id ≤ 0 的是「未选」占位，直接丢掉：留着会让「没选英雄」看起来像选了某个英雄。
 */
export function parseChampionSummary(raw: unknown): ChampionBook {
  const list = Array.isArray(raw) ? raw : [];
  const entries: ChampionInfo[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'number' ? row.id : null;
    if (id === null || !Number.isInteger(id) || id <= 0) continue;
    const roles = Array.isArray(row.roles)
      ? row.roles.filter((role): role is string => typeof role === 'string' && role.length > 0)
      : [];
    entries.push({
      id,
      name: typeof row.name === 'string' ? row.name : '',
      alias: typeof row.alias === 'string' ? row.alias : '',
      roles,
    });
  }
  return new Book(entries);
}

export type ChampionReader = (credentials: ClientCredentials, path: string, timeoutMs?: number) => Promise<unknown>;

/** 读一次英雄表。失败就让调用方决定怎么讲，不在这里吞成空表。 */
export async function fetchChampionBook(
  credentials: ClientCredentials,
  options: { get?: ChampionReader; timeoutMs?: number } = {},
): Promise<ChampionBook> {
  const get: ChampionReader = options.get ?? ((target, path, timeoutMs) => lcuGet<unknown>(target, path, timeoutMs));
  return parseChampionSummary(await get(credentials, CHAMPION_SUMMARY_PATH, options.timeoutMs ?? 3000));
}

/** 职业标签 → 中文。没收录的标签原样返回，方便发现客户端加了新职业。 */
const ROLE_LABELS: Record<string, string> = {
  assassin: '刺客',
  fighter: '战士',
  mage: '法师',
  marksman: '射手',
  support: '辅助',
  tank: '坦克',
};

export function roleLabel(role: string): string {
  const key = role.toLowerCase();
  return ROLE_LABELS[key] ?? role;
}
