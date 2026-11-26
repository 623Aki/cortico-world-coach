/**
 * 客户端现在到底在说什么：把会话原文与几个相关端点一起打出来。
 *
 * 用法：`npx tsx scripts/probe-session.ts [--json]`
 *
 * 为什么不用 `coach_state`：那是归一化之后的成品，模式/队列缺失时它只剩「未识别」，
 * 看不出是字段没给、还是表里没这条。这里打的是客户端原话，排查「新客户端换了形态」时看这个。
 * 只读、不写、不改任何配置。
 */
import { lcuGet, resolveCredentials, LcuError } from '../src/lcu.ts';
import { parseGameVersion } from '../src/modes.ts';

const raw = process.argv.includes('--json');
const { credentials, tried } = await resolveCredentials('');
for (const line of tried) console.log(`· ${line}`);
if (!credentials) {
  console.error('拿不到客户端凭据：客户端没开，或以别的权限启动。');
  process.exit(1);
}
console.log(`· 端口 ${credentials.port}，pid ${credentials.pid}（${credentials.source}）\n`);

async function show(path: string): Promise<unknown> {
  try {
    const value = await lcuGet<unknown>(credentials!, path, 4000);
    return value;
  } catch (err) {
    if (err instanceof LcuError) return `[HTTP ${err.statusCode ?? '?'}] ${err.message}`;
    return `[失败] ${err instanceof Error ? err.message : String(err)}`;
  }
}

const session = await show('/lol-gameflow/v1/session');
const phase = await show('/lol-gameflow/v1/gameflow-phase');
const version = await show('/lol-patch/v1/game-version');
const lobby = await show('/lol-lobby/v2/lobby');
const champSelect = await show('/lol-champ-select/v1/session');

console.log(`gameflow-phase: ${JSON.stringify(phase)}`);
console.log(`game-version:   ${JSON.stringify(parseGameVersion(version))}`);

if (raw) {
  console.log('\n=== /lol-gameflow/v1/session ===');
  console.log(JSON.stringify(session, null, 2));
  console.log('\n=== /lol-lobby/v2/lobby ===');
  console.log(JSON.stringify(lobby, null, 2));
  console.log('\n=== /lol-champ-select/v1/session ===');
  console.log(JSON.stringify(champSelect, null, 2));
} else {
  const facts = (session ?? {}) as { phase?: string; gameData?: Record<string, unknown> };
  const game = facts.gameData ?? {};
  const queue = (game.queue ?? {}) as { id?: number; name?: string };
  console.log('\n=== 会话里和识别有关的字段 ===');
  console.log(`phase          ${JSON.stringify(facts.phase ?? null)}`);
  console.log(`gameData.keys  ${JSON.stringify(Object.keys(game))}`);
  console.log(`gameMode       ${JSON.stringify(game.gameMode ?? null)}`);
  console.log(`map            ${JSON.stringify(game.map ?? null)}`);
  console.log(`queue.id       ${JSON.stringify(queue.id ?? null)}`);
  console.log(`queue.name     ${JSON.stringify(queue.name ?? null)}`);
  console.log(`gameId         ${JSON.stringify(game.gameId ?? null)}`);
  console.log(`gameTime       ${JSON.stringify(game.gameTime ?? null)}`);
  console.log(`isReconnect    ${JSON.stringify(game.isReconnect ?? null)}`);
  console.log(`\n=== lobby 里的队列 ===`);
  const lobbyQueue = (lobby ?? {}) as { gameConfig?: { queueId?: number }; queueId?: number };
  console.log(`lobby.queueId  ${JSON.stringify(lobbyQueue.gameConfig?.queueId ?? lobbyQueue.queueId ?? null)}`);
  console.log(`champ-select   ${typeof champSelect === 'string' ? '没有会话（局内与空闲时该端点回 404，TFT 也不走选人）' : '有会话'}`);
}

// 队列表里这条是什么：登录后一次性拉的目录，确认客户端认的是哪个名字/类型/组。
const queues = await show('/lol-game-queues/v1/queues');
if (Array.isArray(queues)) {
  const ids = [0, 400, 420, 440, 450, 1090, 1100, 1130, 1160, 1210, 2400, 1700, 1710];
  console.log('\n=== 队列表（只挑与模式识别有关的） ===');
  for (const entry of queues as Array<Record<string, unknown>>) {
    const id = Number(entry.id ?? entry.queueId);
    if (!ids.includes(id)) continue;
    console.log(`  ${String(id).padEnd(5)} ${String(entry.type ?? '?').padEnd(22)} ${String(entry.gameMode ?? '?').padEnd(10)} ${String(entry.name ?? entry.shortName ?? '?')}`);
  }
}
