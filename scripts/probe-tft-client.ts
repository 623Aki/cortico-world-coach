/**
 * 诊断：TFT 独立客户端（国服 `TFTTencentClient.exe`）在 LCU 里长什么样。
 *
 *   npx tsx scripts/probe-tft-client.ts
 *
 * 只读。要回答三件事：
 *   1. TFT 客户端是不是复用英雄联盟客户端的 LCU 端口（命令行里的 `-LeagueClientPort`）；
 *   2. 它在 gameflow 里报什么 phase / queue / gameMode，和老版云顶（1090 / 1100 / 1210）有什么不同；
 *   3. LCU 里有没有 tft 专属端点（`/lol-tft/...`），以及队列表里 TFT 的编号段。
 */
import { request } from 'node:https';
import { lcuGet, resolveCredentials } from '../src/lcu.ts';
import { readRunningProcesses } from '../src/game.ts';

const { credentials, tried } = await resolveCredentials('');
console.log(`凭据：${tried.join('；')}`);
if (!credentials) {
  console.log('拿不到客户端凭据。');
  process.exit(1);
}
console.log(`端口 ${credentials.port}，来源 ${credentials.source}\n`);

const found = await readRunningProcesses();
console.log(
  `进程：英雄联盟客户端 ${found.lol}，TFT 客户端 ${found.tft}，对局进程 ${found.game}${found.error ? `，错误 ${found.error}` : ''}\n`,
);

async function show(path: string): Promise<void> {
  try {
    const value = await lcuGet<unknown>(credentials, path, 4000);
    const text = JSON.stringify(value) ?? 'null';
    console.log(`── ${path}\n${text.length > 1200 ? `${text.slice(0, 1200)}…` : text}\n`);
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    console.log(`── ${path}\n[${status ? `HTTP ${status}` : String(err)}]\n`);
  }
}

for (const path of [
  '/lol-gameflow/v1/gameflow-phase',
  '/lol-gameflow/v1/session',
  '/lol-login/v1/session',
  '/lol-summoner/v1/current-summoner',
  '/lol-ranked/v1/current-ranked-stats',
]) {
  await show(path);
}

// TFT 专属端点：独立客户端才有，老版 LoL 里也有 lol-tft 插件，但内容可能不同。
for (const path of [
  '/lol-tft/v1/tft/session',
  '/lol-tft/v1/tft/teams',
  '/lol-tft/v1/tft/parties',
  '/lol-tft/v1/tftpass/lite-pass',
  '/lol-tft/v1/tft/login',
]) {
  await show(path);
}

// 队列表里的 TFT 段：看编号和老版有没有差别。
try {
  const queues = await lcuGet<Array<{ id: number; name?: string; gameMode?: string; type?: string }>>(
    credentials,
    '/lol-game-queues/v1/queues',
    6000,
  );
  const tft = queues.filter((q) => /tft|teamfight/i.test(`${q.name ?? ''} ${q.gameMode ?? ''} ${q.type ?? ''}`));
  console.log(`── 队列表：共 ${queues.length} 条，TFT 相关 ${tft.length} 条`);
  for (const q of tft) console.log(`   ${q.id}  ${q.name ?? ''}  mode=${q.gameMode ?? ''}  type=${q.type ?? ''}`);
  console.log('');
} catch (err) {
  console.log(`队列表读不到：${String(err)}\n`);
}

/** 局内数据端口：老版云顶对局里 2999 不一定在，独立客户端更是未知，所以单独探一次。 */
function lcdProbe(): Promise<string> {
  return new Promise((resolve) => {
    const req = request(
      { host: '127.0.0.1', port: 2999, path: '/liveclientdata/allgamedata', method: 'GET', rejectUnauthorized: false, timeout: 2500 },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve(`HTTP ${res.statusCode}，前 200 字：${body.slice(0, 200)}`));
      },
    );
    req.on('error', (err: Error) => resolve(`不可达（${err.message}）`));
    req.on('timeout', () => {
      req.destroy();
      resolve('超时');
    });
    req.end();
  });
}

console.log(`── 局内数据 127.0.0.1:2999 → ${await lcdProbe()}`);
