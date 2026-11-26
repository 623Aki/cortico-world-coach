/**
 * The client's own queue catalogue, read once per client launch.
 *
 * Two endpoints are tried because they carry different facts. `/lol-game-queues/v1/queues` names the
 * queue type and whether it is ranked; `/lol-game-data/assets/v1/queues.json` is the asset file every
 * client serves, and it only gives a name plus a mode group. Neither is matched on names: those are
 * localized, so classification reads ids, the type string and the mode group instead.
 *
 * Names come back in the client's own language, which is what the person sees, so they are passed
 * through as given rather than translated here.
 */
import type { ClientCredentials } from './lcu.ts';
import { lcuGet } from './lcu.ts';

export type QueueSource = 'game-queues' | 'assets';

/** What the catalogue knows about one queue. Empty strings and `null` mean the client did not say. */
export interface QueueInfo {
  id: number;
  name: string;
  /** `gameSelectModeGroup`, e.g. `kSummonersRift`, `kARAM`, `kTeamfightTactics`. */
  group: string;
  /** Queue type from the game-queues endpoint, e.g. `RANKED_SOLO_5x5`; empty when that endpoint is missing. */
  type: string;
  isRanked: boolean | null;
  gameMode: string;
}

export interface QueueCatalog {
  readonly source: QueueSource;
  readonly size: number;
  get(id: number | null | undefined): QueueInfo | null;
}

const GAME_QUEUES_PATH = '/lol-game-queues/v1/queues';
const ASSET_QUEUES_PATH = '/lol-game-data/assets/v1/queues.json';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function oneQueue(raw: unknown, fallbackId: number | null): QueueInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === 'number' && Number.isInteger(entry.id) ? entry.id : fallbackId;
  if (id === null || !Number.isInteger(id)) return null;
  return {
    id,
    name: text(entry.name) || text(entry.shortName),
    group: text(entry.gameSelectModeGroup),
    type: text(entry.type),
    isRanked: typeof entry.isRanked === 'boolean' ? entry.isRanked : null,
    gameMode: text(entry.gameMode),
  };
}

class Catalog implements QueueCatalog {
  private readonly byId: Map<number, QueueInfo>;

  constructor(entries: Iterable<QueueInfo>, readonly source: QueueSource) {
    this.byId = new Map();
    for (const entry of entries) this.byId.set(entry.id, entry);
  }

  get size(): number {
    return this.byId.size;
  }

  get(id: number | null | undefined): QueueInfo | null {
    if (typeof id !== 'number' || !Number.isInteger(id)) return null;
    return this.byId.get(id) ?? null;
  }
}

/**
 * Accepts either shape the client has shipped for this file: a list of queues, or an object keyed by
 * queue id. Anything else yields an empty catalogue rather than an exception, so a shape change shows up
 * as "queue unknown" instead of a failed poll.
 */
export function parseQueues(raw: unknown, source: QueueSource): QueueCatalog {
  const entries: QueueInfo[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = oneQueue(item, null);
      if (parsed) entries.push(parsed);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const fromKey = Number(key);
      const parsed = oneQueue(value, Number.isInteger(fromKey) ? fromKey : null);
      if (parsed) entries.push(parsed);
    }
  }
  return new Catalog(entries, source);
}

/** One read against the client; injectable so the catalogue can be tested without a client. */
export type QueueReader = (credentials: ClientCredentials, path: string, timeoutMs?: number) => Promise<unknown>;

/** The richer endpoint first; the asset file is the fallback for clients that do not serve it. */
export async function fetchQueueCatalog(
  credentials: ClientCredentials,
  options: { get?: QueueReader; timeoutMs?: number } = {},
): Promise<QueueCatalog> {
  const get: QueueReader = options.get ?? ((target, path, timeoutMs) => lcuGet<unknown>(target, path, timeoutMs));
  const timeoutMs = options.timeoutMs ?? 2500;
  try {
    const rich = await get(credentials, GAME_QUEUES_PATH, timeoutMs);
    const catalog = parseQueues(rich, 'game-queues');
    if (catalog.size > 0) return catalog;
  } catch {
    // Fall through to the asset file: a client without the game-queues plugin still names its queues.
  }
  const assets = await get(credentials, ASSET_QUEUES_PATH, timeoutMs);
  return parseQueues(assets, 'assets');
}
