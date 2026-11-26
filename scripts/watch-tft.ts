/**
 * 诊断：TFT 独立客户端（国服 `TFTTencentClient.exe`）在大厅 / 排队 / 对局三个阶段，分别能从
 * LCU（49212）和 Riot Client（`--riotclient-app-port`）读到什么。
 *
 *   npx tsx scripts/watch-tft.ts            # 一直采，Ctrl+C 停
 *   npx tsx scripts/watch-tft.ts 600        # 采 600 秒
 *
 * 只读，不写任何端点。要回答两个问题：
 *   1. 进对局后有没有可判定的状态（gameflow 一直是 None 的话，只能靠 chat presence 的 gameStatus）；
 *   2. 排队 / 待接受时，`/lol-matchmaking/v1/ready-check` 到底存不存在——不存在就说明自动接受
 *      这条路在 TFT 上根本不经过 LCU。
 *
 * 原始样本按行写进 `logs/tft-watch-<时间>.jsonl`；控制台只在「签名变了」的时候打一行。
 */
import { execFile } from 'node:child_process';
import { mkdirSync, appendFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { lcuGet, LcuError, resolveCredentials, type ClientCredentials } from '../src/lcu.ts';
import { judgeTftState, parseTftPresence, tftLine } from '../src/tftclient.ts';

const SECONDS = Number(process.argv[2] ?? 0);
const INTERVAL_MS = 500;

/** Riot Client 的端口 / 令牌，从 `LeagueClientUx.exe` 的命令行拿（`--riotclient-*`）。 */
interface RiotCreds {
  port: number;
  token: string;
}

function runPowerShell(script: string): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout)),
    );
  });
}

async function riotCredentials(): Promise<RiotCreds | null> {
  const out = await runPowerShell(
    '$ProgressPreference = "SilentlyContinue"; ' +
      'Get-CimInstance Win32_Process -Filter "Name=\'LeagueClientUx.exe\'" | ForEach-Object { $_.CommandLine }',
  );
  const port = /--riotclient-app-port[= ]"?(\d{2,5})/.exec(out);
  const token = /--riotclient-auth-token[= ]"?([\w-]+)/.exec(out);
  if (!port || !token) return null;
  return { port: Number(port[1]), token: token[1] };
}

function riotGet(creds: RiotCreds, path: string, timeoutMs = 1500): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const auth = Buffer.from(`riot:${creds.token}`).toString('base64');
    const req = request(
      {
        host: '127.0.0.1',
        port: creds.port,
        path,
        method: 'GET',
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) >= 400) {
            reject(new LcuError(`${path} answered ${res.statusCode}`, res.statusCode ?? null));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new LcuError(`${path} did not return JSON`));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new LcuError(`${path} timed out`)));
    req.on('error', (err) => reject(err instanceof LcuError ? err : new LcuError(String(err))));
    req.end();
  });
}

/** 进程状态：TFT 在不在、对局进程在不在、TFT 连了几个非回环地址（局内会明显变多）、窗口标题。 */
interface Processes {
  lol: boolean;
  tft: boolean;
  game: boolean;
  tftRemotes: number;
  /** UE 客户端的窗口标题。大厅是产品名，进对局后若变了，就是一条不用碰网络的判定依据。 */
  tftTitle: string;
}

async function readProcesses(): Promise<Processes> {
  const out = await runPowerShell(
    '$ProgressPreference = "SilentlyContinue"; ' +
      'Get-CimInstance Win32_Process | Where-Object { $_.Name -match \'LeagueClientUx|TFTTencentClient|League of Legends.exe\' } | ForEach-Object { $_.Name }',
  );
  const names = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const [conns, titles] = await Promise.all([
    runPowerShell(
      '$ProgressPreference = "SilentlyContinue"; ' +
        'Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Where-Object { $_.RemoteAddress -notmatch \'^(127\\.|::1|0\\.0\\.0\\.0)\' -and $_.OwningProcess -in (Get-Process TFTTencentClient* -ErrorAction SilentlyContinue).Id } | Measure-Object | Select-Object -ExpandProperty Count',
    ),
    runPowerShell(
      '$ProgressPreference = "SilentlyContinue"; ' +
        'Get-Process TFTTencentClient* -ErrorAction SilentlyContinue | ForEach-Object { $_.MainWindowTitle }',
    ),
  ]);
  return {
    lol: names.some((n) => n === 'LeagueClientUx.exe'),
    tft: names.some((n) => n.startsWith('TFTTencentClient')),
    game: names.some((n) => n === 'League of Legends.exe'),
    tftRemotes: Number(conns.trim()) || 0,
    tftTitle: titles.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '',
  };
}

interface Sample {
  at: string;
  phase: string;
  gameStatus: string;
  gameMode: string;
  queueId: string;
  gameId: string;
  /** `/lol-matchmaking/v1/ready-check` → 状态码 + 内容摘要；404 就是「没有这个端点」。 */
  readyCheck: string;
  lobby: string;
  search: string;
  riotRegion: string;
  processes: Processes;
  /** 产品里的判定（`tftclient.ts` 的那一份），采样的意义就是看它跟现场对不对得上。 */
  verdict: string;
}

async function sample(creds: ClientCredentials, riot: RiotCreds | null): Promise<Sample> {
  const get = async (path: string): Promise<{ code: string; body: unknown }> => {
    try {
      return { code: '200', body: await lcuGet<unknown>(creds, path, 2000) };
    } catch (err) {
      const status = (err as LcuError).statusCode;
      return { code: status ? `HTTP ${status}` : 'ERR', body: null };
    }
  };

  const [me, ready, lobby, search] = await Promise.all([
    get('/lol-chat/v1/me'),
    get('/lol-matchmaking/v1/ready-check'),
    get('/lol-lobby/v2/lobby'),
    get('/lol-matchmaking/v1/search'),
  ]);

  let riotRegion = '';
  if (riot) {
    try {
      riotRegion = JSON.stringify(await riotGet(riot, '/riotclient/region-locale')).slice(0, 120);
    } catch {
      riotRegion = 'ERR';
    }
  }

  const lol = (me.body ?? {}) as Record<string, string>;
  const node = (lol.lol ?? {}) as Record<string, string>;
  const brief = (v: { code: string; body: unknown }): string => {
    if (v.body === null) return v.code;
    const text = JSON.stringify(v.body) ?? 'null';
    return `${v.code} ${text.length > 200 ? text.slice(0, 200) + '…' : text}`;
  };

  const processes = await readProcesses();
  const phase = String((await get('/lol-gameflow/v1/gameflow-phase')).body ?? '?').replace(/"/g, '');
  const presence = parseTftPresence(me.body);
  const verdict = tftLine(
    judgeTftState({
      presence,
      clientUp: processes.tft,
      // 以「LoL 自己说在局内」为准：那时 presence 的 inGame 属于 LoL 那一局。
      lolInGame: phase === 'InProgress' || phase === 'GameStart' || phase === 'Reconnect',
    }),
  );

  return {
    at: new Date().toISOString(),
    phase,
    gameStatus: node.gameStatus ?? '',
    gameMode: node.gameMode ?? '',
    queueId: node.queueId ?? '',
    gameId: node.gameId ?? '',
    readyCheck: brief(ready),
    lobby: brief(lobby),
    search: brief(search),
    riotRegion,
    processes,
    verdict,
  };
}

/** 只把「阶段/状态」的变化当变化，时间戳不算。 */
function signature(s: Sample): string {
  return [
    s.phase,
    s.gameStatus,
    s.gameMode,
    s.queueId,
    s.gameId,
    s.readyCheck.slice(0, 40),
    s.lobby.slice(0, 40),
    s.search.slice(0, 40),
    s.processes.lol,
    s.processes.tft,
    s.processes.game,
    s.processes.tftRemotes > 3 ? 'many' : String(s.processes.tftRemotes),
    s.processes.tftTitle,
    s.verdict,
  ].join('|');
}

function line(s: Sample): string {
  return (
    `${s.at.slice(11, 19)} phase=${s.phase} 状态=${s.gameStatus || '-'} 模式=${s.gameMode || '-'}` +
    ` 队列=${s.queueId || '-'} 局号=${s.gameId || '-'}` +
    ` | ready=${s.readyCheck.split(' ')[0]} lobby=${s.lobby.split(' ')[0]} search=${s.search.split(' ')[0]}` +
    ` | TFT远连=${s.processes.tftRemotes} 窗口=「${s.processes.tftTitle}」 对局进程=${s.processes.game ? '在' : '无'}` +
    `\n   → ${s.verdict}`
  );
}

const { credentials, tried } = await resolveCredentials('');
console.log(`凭据：${tried.join('；')}`);
if (!credentials) process.exit(1);
const riot = await riotCredentials();
console.log(`LCU 端口 ${credentials.port}；Riot Client 端口 ${riot ? riot.port : '没读到'}`);

mkdirSync('logs', { recursive: true });
const file = join('logs', `tft-watch-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
console.log(`样本写入 ${file}\n`);

let last = '';
const deadline = SECONDS > 0 ? Date.now() + SECONDS * 1000 : Number.POSITIVE_INFINITY;
let first = true;
while (Date.now() < deadline) {
  try {
    const s = await sample(credentials, riot);
    const sig = signature(s);
    appendFileSync(file, `${JSON.stringify(s)}\n`, 'utf8');
    if (first || sig !== last) {
      console.log(line(s));
      last = sig;
      first = false;
    }
  } catch (err) {
    console.log(`${new Date().toISOString().slice(11, 19)} 采样失败：${String(err)}`);
  }
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
}
console.log(`\n结束。样本在 ${file}`);
