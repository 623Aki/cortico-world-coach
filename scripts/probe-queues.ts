/**
 * Prints how a queue dump classifies, one line per bucket.
 *
 * Usage: `npx tsx scripts/probe-queues.ts <path to queues.json>`
 *
 * The dump is whatever the client serves at `/lol-game-data/assets/v1/queues.json` (or the richer
 * `/lol-game-queues/v1/queues`). Kept as a script because it answers the V1 question — "what does the
 * client call the queue I just played" — without touching the World.
 */
import { readFileSync } from 'node:fs';
import { queueKindOf, queueLine, type QueueKind } from '../src/modes.ts';
import { parseQueues } from '../src/queues.ts';

const path = process.argv[2];
if (!path) {
  console.error('Usage: npx tsx scripts/probe-queues.ts <queues.json>');
  process.exit(1);
}

const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
const catalog = parseQueues(raw, 'assets');
console.log(`条目 ${catalog.size}`);

const counts = new Map<QueueKind, number>();
const samples = new Map<QueueKind, string[]>();
for (const entry of Array.isArray(raw) ? raw : Object.values(raw as Record<string, unknown>)) {
  const id = (entry as { id?: number }).id;
  if (typeof id !== 'number') continue;
  const kind = queueKindOf(id, catalog.get(id));
  counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const list = samples.get(kind) ?? [];
  const line = queueLine(id, null, kind, catalog.get(id));
  if (list.length < 5 && !list.includes(line)) list.push(line);
  samples.set(kind, list);
}

for (const [kind, count] of [...counts].sort((a, b) => b[1] - a[1])) {
  console.log(`${kind.padEnd(12)} ${String(count).padStart(4)}  ${(samples.get(kind) ?? []).join(' | ')}`);
}
