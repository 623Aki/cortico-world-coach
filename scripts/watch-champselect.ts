/**
 * 诊断：选人阶段到底给了什么。每 300ms 看一眼，字段一变就打一行，原文写进 logs/。
 *
 *   npx tsx scripts/watch-champselect.ts        # Ctrl+C 结束
 *
 * 存在的理由：`benchChampions` 在新版大乱斗里是空的，真正的「我方可选」在
 * `/lol-lobby-team-builder/champ-select/v1/subset-champion-list`。这个脚本把两个端点在同一时刻的
 * 应答一起存下来，用来确认「英雄是什么时候出现的、出现在哪个字段」。
 *
 * 只读：两个 GET，不写客户端，不写配置。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lcuGet, LcuError, resolveCredentials } from '../src/lcu.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = join(HERE, '..', 'logs');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const LOG_PATH = join(LOG_DIR, `champselect-${STAMP}.jsonl`);

const SUBSET_PATH = '/lol-lobby-team-builder/champ-select/v1/subset-champion-list';
const SESSION_PATH = '/lol-champ-select/v1/session';
const PHASE_PATH = '/lol-gameflow/v1/gameflow-phase';

const { credentials, tried } = await resolveCredentials('');
if (!credentials) {
  for (const line of tried) console.error(`· ${line}`);
  console.error('拿不到客户端凭据。');
  process.exit(1);
}
mkdirSync(LOG_DIR, { recursive: true });
console.log(`凭据：端口 ${credentials.port}；记录到 ${LOG_PATH}`);
console.log('等选人阶段……（Ctrl+C 结束）');

async function read(path: string): Promise<unknown> {
  try {
    return await lcuGet<unknown>(credentials!, path, 1500);
  } catch (err) {
    return err instanceof LcuError ? { __http: err.statusCode } : { __error: String(err) };
  }
}

interface Row {
  at: string;
  phase: string;
  timerPhase: string;
  localCellId: number | null;
  myTeam: Array<{ cellId: number | null; championId: number | null; intent: number | null; position: string }>;
  bench: number[];
  /** `benchChampions` 原始条数；-1 表示会话里**根本没有这个字段**（比「有字段但为空」更严重）。 */
  benchRaw: number;
  /** 会话里所有和英雄/候选相关的顶层字段名，用来发现改名或换了新字段。 */
  keys: string[];
  subset: number[];
  rerollsRemaining: unknown;
  note: string;
}

function shape(session: unknown, subset: unknown, phase: string): Row {
  const s = (session && typeof session === 'object' ? session : {}) as Record<string, unknown>;
  const board = Array.isArray(s.myTeam) ? s.myTeam : [];
  const bench = Array.isArray(s.benchChampions) ? s.benchChampions : [];
  return {
    at: new Date().toISOString(),
    phase,
    timerPhase: typeof (s.timer as Record<string, unknown> | undefined)?.phase === 'string'
      ? ((s.timer as Record<string, unknown>).phase as string)
      : '',
    localCellId: typeof s.localPlayerCellId === 'number' ? s.localPlayerCellId : null,
    myTeam: board.map((raw) => {
      const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      return {
        cellId: typeof row.cellId === 'number' ? row.cellId : null,
        championId: typeof row.championId === 'number' ? row.championId : null,
        intent: typeof row.championPickIntent === 'number' ? row.championPickIntent : null,
        position: typeof row.assignedPosition === 'string' ? row.assignedPosition : '',
      };
    }),
    bench: bench
      .map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>).championId : null))
      .filter((id): id is number => typeof id === 'number'),
    benchRaw: Array.isArray(s.benchChampions) ? s.benchChampions.length : -1,
    keys: Object.keys(s).filter((key) => /champ|bench|pick|subset|aram/i.test(key)).sort(),
    subset: Array.isArray(subset) ? subset.filter((id): id is number => typeof id === 'number') : [],
    rerollsRemaining: s.rerollsRemaining ?? null,
    note: '',
  };
}

/** 只关心「英雄/阶段/字段变了没有」，其余字段（计时器、对话）每拍都在动，不该当变化。 */
function signature(row: Row): string {
  return [
    row.phase,
    row.timerPhase,
    row.myTeam.map((p) => `${p.cellId}:${p.championId}:${p.intent}`).join(','),
    row.bench.join(','),
    row.keys.join(','),
    row.subset.join(','),
  ].join('|');
}

let last = '';
for (;;) {
  const phaseRaw = await read(PHASE_PATH);
  const phase = typeof phaseRaw === 'string' ? phaseRaw : '';
  if (phase !== 'ChampSelect') {
    if (last !== `idle:${phase}`) {
      console.log(`[${new Date().toTimeString().slice(0, 8)}] 不在选人阶段（${phase}）`);
      last = `idle:${phase}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    continue;
  }
  const [session, subset] = await Promise.all([read(SESSION_PATH), read(SUBSET_PATH)]);
  const row = shape(session, subset, phase);
  const sig = signature(row);
  if (sig !== last) {
    last = sig;
    const line = JSON.stringify(row);
    appendFileSync(LOG_PATH, `${line}\n`);
    console.log(
      `${row.at.slice(11, 19)} ${row.timerPhase} 我方[${row.myTeam
        .map((p) => p.championId ?? p.intent ?? '-')
        .join(',')}] 可用[${row.bench.join(',')}](${row.benchRaw < 0 ? '会话没这个字段' : `原始 ${row.benchRaw} 条`}) 子集[${row.subset.join(',')}]`,
    );
    console.log(`           相关字段：${row.keys.join(', ') || '（一个都没有）'}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}
