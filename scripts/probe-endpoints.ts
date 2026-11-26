/**
 * 诊断：把「对局是否还在」与「选人会话现在给什么」一次性打出来。
 *
 *   npx tsx scripts/probe-endpoints.ts            # 打一眼
 *   npx tsx scripts/probe-endpoints.ts --watch    # 每 2 秒重复，看阶段怎么变
 *
 * 只读，不写。
 */
import { lcuGet, LcuError, resolveCredentials } from '../src/lcu.ts';

const watch = process.argv.includes('--watch');
const { credentials, tried } = await resolveCredentials('');
if (!credentials) {
  for (const line of tried) console.error(`· ${line}`);
  console.error('拿不到客户端凭据。');
  process.exit(1);
}

async function show(path: string): Promise<unknown> {
  try {
    return await lcuGet<unknown>(credentials, path, 4000);
  } catch (err) {
    if (err instanceof LcuError) return `[HTTP ${err.statusCode ?? '?'}]`;
    return `[失败] ${err instanceof Error ? err.message : String(err)}`;
  }
}

const PATHS = [
  '/lol-gameflow/v1/gameflow-phase',
  '/lol-gameflow/v1/session',
  '/lol-champ-select/v1/session',
  '/lol-end-of-game/v1/state',
  '/lol-gameflow/v1/availability',
];

async function once(): Promise<void> {
  const stamp = new Intl.DateTimeFormat('en-GB', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());
  console.log(`\n──────── ${stamp} ────────`);
  for (const path of PATHS) {
    const value = await show(path);
    if (typeof value === 'string') {
      console.log(`${path}  →  ${value}`);
      continue;
    }
    if (path.endsWith('session') && path.includes('gameflow')) {
      const facts = value as { phase?: string; gameData?: Record<string, unknown> };
      const game = facts.gameData ?? {};
      const queue = (game.queue ?? {}) as { id?: number; name?: string };
      console.log(`${path}  →  phase=${facts.phase} queue=${queue.id ?? 'null'}(${queue.name ?? ''})`);
      console.log(`    gameData.keys=${JSON.stringify(Object.keys(game))}`);
      console.log(`    gameId=${JSON.stringify(game.gameId)} gameTime=${JSON.stringify(game.gameTime)}`);
      continue;
    }
    const text = JSON.stringify(value) ?? 'null';
    console.log(`${path}  →  ${text.length > 700 ? `${text.slice(0, 700)}…` : text}`);
  }
}

await once();
if (watch) {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await once();
  }
}
